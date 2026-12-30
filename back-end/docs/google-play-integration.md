# Google Play Integration

Records Google Play sales, renewals, cancellations and refunds next to the App Store's.

## Overview

Google Play sends a Real-time Developer Notification (RTDN) through Cloud Pub/Sub whenever a purchase changes. The notification only says *that* something changed, so the backend then asks the Play Developer API for the purchase and records the answer. An optional reconciliation job asks again on a schedule, for notifications that were missed.

Google Play support is off until `GOOGLE_SERVICE_ACCOUNT_JSON` is set. Until then the webhook answers 404.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `GOOGLE_SERVICE_ACCOUNT_JSON` | To turn it on | The service account's key: the JSON itself on one line, or the path to the file |
| `GOOGLE_PUSH_AUTH_EMAIL` | With the above | The service account the Pub/Sub push subscription authenticates as |
| `GOOGLE_PUSH_TOKEN_AUDIENCE` | With the above | The audience set on the push subscription |
| `GOOGLE_RECONCILE_INTERVAL_MS` | No | Time between reconciliation runs, up to about 24 days. It never runs when unset |
| `REPORTING_CURRENCY` | No | The currency of the revenue figures, like `USD`. Unset, it is the one most sales' products are priced in |
| `GOOGLE_PUBLISHER_SCOPE` | No | The OAuth scope; the default is `https://www.googleapis.com/auth/androidpublisher` |

The server refuses to start when the service account can't be read or a required variable is missing, and says which. In Docker, a key file has to be mounted into the container.

## Setup

1. **Google Cloud project:** enable the *Google Play Android Developer API* and the *Cloud Pub/Sub API*.
2. **Service account for the Play API:** create one and download a JSON key. This is `GOOGLE_SERVICE_ACCOUNT_JSON`.
3. **Play Console access:** under *Users and permissions*, invite that service account's email. Give it permission to view app information, to **view financial data**, and to **manage orders and subscriptions**, for each app. Without access to orders, notifications fail and Pub/Sub keeps retrying them until it is granted.
4. **Pub/Sub topic:** create a topic and give `google-play-developer-notifications@system.gserviceaccount.com` the *Pub/Sub Publisher* role on it.
5. **Push subscription:** add one to the topic with
   - the endpoint `https://your-api-domain.com/api/v1/webhooks/google`,
   - authentication enabled, with a service account (`GOOGLE_PUSH_AUTH_EMAIL`; it can be a second one without any other access),
   - an audience (`GOOGLE_PUSH_TOKEN_AUDIENCE`; the endpoint's URL is a good choice),
   - payload unwrapping off.
6. **Play Console:** for each app, enter the topic's full name under *Monetization setup* and turn on notifications for subscriptions, voided purchases **and all one-time products**.

To check it, send a test notification from *Monetization setup*. The log says `Ignoring a Google push with no storable notification`: it arrived and passed verification. Then buy something with a license tester account. It is recorded as Sandbox, which the revenue figures leave out.

## Webhook

`POST /api/v1/webhooks/google`

The request must carry a token signed by Google, for the configured audience and from the configured service account.

| Answer | When | Pub/Sub |
|---|---|---|
| 200 | Recorded, seen before, or nothing to record | Done |
| 400 | Not a Pub/Sub message | Retries |
| 401 | Failed verification | Retries |
| 404 | Google Play is off | Retries |
| 500 | Google or the database couldn't be reached, Google refused access, or the order isn't paid or available yet | Retries |

Nothing is stored on a 500, so a retry starts over. An order that still isn't ready a day after the event is given up on: the rest is recorded, and the log warns about the missing sale. Verified notifications are kept in `google_notifications` with their original payload, once per message ID.

## How purchases are recorded

- **Status** comes from Google's `subscriptionState`:

  | Google | Recorded as |
  |---|---|
  | Active, in grace period | `active`, or `recovered` after a recovery until the next renewal |
  | Canceled | `active` with `will_renew = false` until it expires, then `churned` |
  | On hold, paused, expired | `churned` |
  | Pending | Not recorded |

- **Products** are named `productId:basePlanId` for subscriptions, because one product can be sold monthly and yearly at different prices. One-time products use their product ID. A product you made in the dashboard is matched by that name; just the `productId` also works for a subscription with a single base plan.
- **Renewals** that were processed late or missed are recorded with the next one, each at its own date. The first time a subscription is seen, that includes its whole history.
- **Amounts:** a sale stores what the customer paid, tax included. The revenue figures use the product's price, as they do for Apple. A new product takes the price Google lists for it in the reporting currency (`REPORTING_CURRENCY`, or the one most sales' products are priced in), whatever its first buyer paid in. If Google lists none, its sales count as 0 and the log says so, until you set a price on the Products page and apply it to past sales. Prices edited there are never overwritten. Free trials and promo codes count as 0.
- **Customers** are the `obfuscatedExternalAccountId` your app passes to the Billing Library, or `google:<purchase token>` without one. Set it in your app to see one customer across purchases.
- **Order:** an event older than what is recorded never overwrites it.
- **Replaced purchases** (a plan change, or signing up again) are `churned` for good, even while Google still reports paid time left on them.
- **Refunds** come from voided purchase notifications and reverse the original sale once. A refund *without* revoking the purchase isn't reported as voided; reconciliation finds it by looking up the order.
- **Apps** are told apart by platform, so an iOS and an Android app can share an identifier.

## Reconciliation

With `GOOGLE_RECONCILE_INTERVAL_MS` set, the server checks each known Android app, and any a notification named in the last 30 days, on that schedule. Restarts don't start the wait over: a run that is due by then comes a minute after the start. It looks at:

- subscriptions that aren't churned, and those that ran out in the last 120 days and may come back from a hold or pause;
- purchases from the last 30 days that a notification named but that weren't recorded;
- Google's list of refunds from the last 30 days;
- the order of each paid sale from the last 60 days, since that list leaves out refunds that let the customer keep the purchase.

It makes one request at a time. A failure is logged and the rest goes on, except on HTTP 401, 403 and 429, which end the run for that app. If Google gives no access token at all, the whole run ends. Google forgets subscriptions 60 days after they expire; one that is still running here by then is marked as churned.

It can't find a purchase that no notification ever named, since Google has no list of purchases to ask for.

## Known limits

- **Partial refunds** don't reduce revenue. Google only sends notifications for those by quantity, which are stored; one by amount, made in the Play Console, leaves no trace here.
- **Refunds without revoking** need reconciliation to be on, and are missed when made more than 60 days after the sale.
- **Acknowledging purchases** is up to your app or its backend. Google refunds a purchase that isn't acknowledged within three days (sooner for prepaid plans under a week), and Wildberry never does it.
- **Chargeback reviews** (`pendingRefundReviewNotification`) aren't stored or answered. The log warns with the order ID; Google wants an answer through `orders.reviewrefund` within 24 hours.
- **One-time products with several purchase options** count at the price of the first one sold.
- **Subscriptions with add-ons** are tracked as one item.
- **Plans shorter than about a year** count as monthly, so a 3- or 6-month plan overstates MRR.
- **Changing plans** makes a new purchase and marks the old one churned, which slightly raises the churn rate.
- **Apprise** only gets Apple's notifications for now.

## References

- [RTDN reference](https://developer.android.com/google/play/billing/rtdn-reference)
- [Google Play Developer API](https://developers.google.com/android-publisher)
- [Authenticated Pub/Sub push](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions)
