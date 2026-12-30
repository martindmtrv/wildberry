import { query } from '../database';
import { appriseDefaults } from '../config';
import Logger from '../utils/Logger';
import { VerifiedNotification } from '../utils/jwsVerify';

/**
 * Passing App Store notifications on to an Apprise API server
 * (https://github.com/caronc/apprise-api), which delivers them to whatever
 * it has configured: ntfy, Telegram, email and so on.
 */
export interface ForwardSettings {
  enabled: boolean;
  /** An Apprise API notify endpoint, e.g. http://apprise:8000/notify/mykey */
  url: string;
  /** Apprise tag(s) to notify; empty notifies the key's untagged services */
  tag: string;
  /** Which kinds of notification to pass on; see CATEGORIES */
  categories: string[];
}

// Notification types by the kind of event they are. A type not listed here
// (TEST, price increases, renewal extensions) is "other".
export const CATEGORIES: Record<string, string[]> = {
  purchases: ['SUBSCRIBED', 'ONE_TIME_CHARGE', 'OFFER_REDEEMED'],
  renewals: ['DID_RENEW'],
  cancellations: ['DID_CHANGE_RENEWAL_STATUS', 'DID_CHANGE_RENEWAL_PREF', 'EXPIRED', 'GRACE_PERIOD_EXPIRED', 'DID_FAIL_TO_RENEW'],
  refunds: ['REFUND', 'REFUND_DECLINED', 'REFUND_REVERSED', 'REVOKE', 'CONSUMPTION_REQUEST'],
  other: [],
};

const SETTINGS_KEY = 'apprise';

type AppriseType = 'info' | 'success' | 'warning' | 'failure';

export interface AppriseMessage {
  title: string;
  body: string;
  type: AppriseType;
}

export function categoryOf(notificationType: string): string {
  return Object.keys(CATEGORIES).find((category) => CATEGORIES[category].includes(notificationType)) ?? 'other';
}

/** The saved settings, or the APPRISE_* environment defaults before any are saved. */
export async function getForwardSettings(): Promise<ForwardSettings> {
  const result = await query('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
  const saved = result.rows[0]?.value;
  const defaults: ForwardSettings = {
    enabled: Boolean(appriseDefaults.url),
    url: appriseDefaults.url,
    tag: appriseDefaults.tag,
    categories: Object.keys(CATEGORIES),
  };
  return saved ? { ...defaults, ...(typeof saved === 'string' ? JSON.parse(saved) : saved) } : defaults;
}

export async function saveForwardSettings(input: Partial<ForwardSettings>): Promise<ForwardSettings> {
  const url = (input.url ?? '').trim();
  if (url && !/^https?:\/\//i.test(url)) {
    throw new Error('The Apprise URL must start with http:// or https://');
  }
  const settings: ForwardSettings = {
    enabled: Boolean(input.enabled) && Boolean(url),
    url,
    tag: (input.tag ?? '').trim(),
    categories: (input.categories ?? []).filter((category) => category in CATEGORIES),
  };
  await query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SETTINGS_KEY, JSON.stringify(settings)]
  );
  return settings;
}

/**
 * Posts one message to the Apprise API.
 * @throws If the server can't be reached or doesn't answer 2xx
 */
export async function sendApprise(settings: Pick<ForwardSettings, 'url' | 'tag'>, message: AppriseMessage): Promise<void> {
  const response = await fetch(settings.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...message, format: 'text', ...(settings.tag ? { tag: settings.tag } : {}) }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200);
    throw new Error(`Apprise answered ${response.status}${detail ? `: ${detail}` : ''}`);
  }
}

const money = (amount: number, currency: string) => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount} ${currency}`;
  }
};

function label(notificationType: string, subtype?: string): [string, AppriseType] {
  switch (notificationType) {
    case 'SUBSCRIBED':
      return [subtype === 'RESUBSCRIBE' ? 'Resubscribed' : 'New subscription', 'success'];
    case 'ONE_TIME_CHARGE':
      return ['New purchase', 'success'];
    case 'OFFER_REDEEMED':
      return ['Offer redeemed', 'success'];
    case 'DID_RENEW':
      return [subtype === 'BILLING_RECOVERY' ? 'Subscription recovered' : 'Subscription renewed', 'success'];
    case 'DID_CHANGE_RENEWAL_STATUS':
      return subtype === 'AUTO_RENEW_DISABLED' ? ['Auto-renew turned off', 'warning'] : ['Auto-renew turned back on', 'info'];
    case 'DID_CHANGE_RENEWAL_PREF':
      return subtype === 'UPGRADE' ? ['Plan upgraded', 'success'] : subtype === 'DOWNGRADE' ? ['Plan downgrade scheduled', 'warning'] : ['Plan change cancelled', 'info'];
    case 'EXPIRED':
      return ['Subscription expired', 'warning'];
    case 'GRACE_PERIOD_EXPIRED':
      return ['Grace period expired', 'warning'];
    case 'DID_FAIL_TO_RENEW':
      return ['Renewal failed', 'warning'];
    case 'REFUND':
      return ['Refund', 'failure'];
    case 'REFUND_DECLINED':
      return ['Refund declined', 'info'];
    case 'REFUND_REVERSED':
      return ['Refund reversed', 'success'];
    case 'CONSUMPTION_REQUEST':
      return ['Refund requested', 'warning'];
    case 'REVOKE':
      return ['Family Sharing access revoked', 'warning'];
    case 'TEST':
      return ['Test notification', 'info'];
    default:
      return [notificationType, 'info'];
  }
}

/** The message for a notification, e.g. "Hotline: New subscription" / "Pro Monthly · $2.99 · USA". */
export function describeNotification(notification: VerifiedNotification, appName?: string, productName?: string): AppriseMessage {
  const tx = notification.transaction;
  let [text, type] = label(notification.notificationType as string, notification.subtype as string | undefined);
  // A family member's copy of someone else's purchase: Apple notifies it
  // with its own transaction ID, but it is no charge (and no sale)
  const familyShared = tx?.inAppOwnershipType === 'FAMILY_SHARED';
  if (familyShared && type === 'success') {
    [text, type] = ['Shared with family', 'info'];
  }
  const details: string[] = [];
  if (tx?.productId) details.push(productName || tx.productId);
  if (familyShared) details.push('Family Sharing, no charge');
  else if (tx?.price !== undefined && tx.currency) details.push(money(tx.price / 1000, tx.currency));
  if (tx?.storefront) details.push(tx.storefront);
  if (notification.data?.environment === 'Sandbox') details.push('Sandbox');
  return {
    title: `${appName || notification.data?.bundleId || 'App Store'}: ${text}`,
    body: details.join(' · ') || text,
    type,
  };
}

/**
 * Passes a stored notification on to Apprise if forwarding is on and its
 * kind is selected, and records the outcome on its row. Never throws: a
 * notification Apple delivered stays delivered whatever Apprise does.
 */
export async function forwardNotification(notification: VerifiedNotification): Promise<void> {
  const uuid = notification.notificationUUID;
  try {
    const settings = await getForwardSettings();
    if (!settings.enabled || !settings.url) return;
    if (!settings.categories.includes(categoryOf(notification.notificationType as string))) return;

    const names = await query(
      `SELECT a.name as app_name, p.name as product_name
       FROM apps a LEFT JOIN products p ON p.app_id = a.id AND p.store_product_id = $2
       WHERE a.bundle_id = $1 AND a.platform = 'ios'`,
      [notification.data?.bundleId ?? null, notification.transaction?.productId ?? null]
    );
    await sendApprise(settings, describeNotification(notification, names.rows[0]?.app_name, names.rows[0]?.product_name));
    await query('UPDATE apple_notifications SET forwarded_at = NOW(), forward_error = NULL WHERE notification_uuid = $1', [uuid]);
  } catch (error: any) {
    Logger.error(`Failed to forward Apple notification ${uuid} to Apprise: ${error.message}`);
    await query('UPDATE apple_notifications SET forward_error = $2 WHERE notification_uuid = $1', [uuid, String(error.message).slice(0, 500)])
      .catch(() => undefined);
  }
}
