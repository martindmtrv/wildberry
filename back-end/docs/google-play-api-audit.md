# Google Play API audit

Cross-reference of the Google Play implementation (`src/services/googleService.ts`,
`googleSales.ts`, `googleReconcile.ts`, `src/modules/webhooks/google*.ts`,
`src/utils/googleAuth.ts`, `googleVerify.ts`) against Google's official
documentation, verified on 2026-12-30:

- [RTDN reference](https://developer.android.com/google/play/billing/rtdn-reference)
- [Google Play Developer API REST reference](https://developers.google.com/android-publisher/api-ref/rest)
- Discovery document: `https://androidpublisher.googleapis.com/$discovery/rest?version=v3`
  (fetched live; used to confirm query parameters)

Verdict: endpoints, auth and notification codes match the official spec. A
second review on the same day found one bug, now fixed: refunds made without
revoking the purchase were not recorded (see "Refunds without revoking"). Some
Google features are not handled; they are listed under "Known gaps".

## Verified against the docs

### Endpoints (`googleService.ts`)

| Wildberry call | Google's spec | Match |
|---|---|---|
| `GET .../purchases/subscriptionsv2/tokens/{token}` | `subscriptionsv2.get` | ✓ |
| `GET .../purchases/products/{productId}/tokens/{token}` | `products.get` | ✓ |
| `GET .../orders/{orderId}` | `orders.get` | ✓ |
| `GET .../subscriptions/{productId}` | `monetization.subscriptions.get` | ✓ |
| `GET .../oneTimeProducts/{productId}` | `monetization.onetimeproducts.get` | ✓ |
| `GET .../purchases/voidedpurchases?type=1&token=...` | `purchases.voidedpurchases.list` | ✓ |

- Base `https://androidpublisher.googleapis.com/androidpublisher/v3/applications` is correct.
- `type=1` on voided purchases includes subscription voids, per the discovery
  doc; renewal orders share a purchase token, and Wildberry identifies refunds by
  `orderId`, which is exactly what Google recommends for that mode.
- Voided purchases default window is "now − 30 days" per the docs, matching the
  reconcile job's assumption. The list holds revoked purchases only; see below. `?token=` pagination matches the discovery doc
  (flat `token` parameter).

### Auth

- Service-account JWT-bearer flow to `https://oauth2.googleapis.com/token`,
  scope `androidpublisher` — the scope every method requires. ✓
- Token cached until 5 minutes before expiry. Requests that arrive together
  with no cached token each mint one, which is harmless. ✓
- Push verification (`googleVerify.ts`): JWKS at
  `https://www.googleapis.com/oauth2/v3/certs`, issuer accepted in both
  spellings Google uses, audience from configuration only, plus `email` and
  `email_verified` checks. Fails closed on every error. Matches Google's
  authenticated-push guidance. ✓

### RTDN handling (`modules/webhooks/googleService.ts`)

- DeveloperNotification envelope: base64 `message.data`, top-level
  `packageName` / `eventTimeMillis` (long or string), mutually exclusive
  notification kinds, unknown kinds/codes degrade safely. ✓
- Subscription notification codes 1–13 and 17–22 match Google's current table,
  including code 8 (`SUBSCRIPTION_PRICE_CHANGE_CONFIRMED`, deprecated by
  Google but still listed). One-time product codes 1/2/3
  (purchased/canceled/rewarded) ✓. `refundType=1` = full refund;
  quantity-based partial refunds (`2`) are warned about and skipped, as
  documented in `google-play-integration.md`. ✓
- `subscriptionState` values used (`ACTIVE`, `IN_GRACE_PERIOD`, `CANCELED`,
  `ON_HOLD`, `PAUSED`, `EXPIRED`) are all real enum members of
  `SubscriptionPurchaseV2`; unknown states (e.g. pending) → not recorded,
  matching the doc's "Pending: not recorded". ✓
- Sandbox detection uses the API's answer rather than the message attribute:
  `testPurchase` for subscriptions, `purchaseType = 0` for one-time products.

### Refunds without revoking (fixed)

Google's [Voided Purchases page](https://developers.google.com/android-publisher/voided-purchases)
says: "If a developer refunds a purchase without setting the revoke option, the
order will not be returned by the API." The RTDN reference doesn't say whether a
notification is sent for one; we assume not. Such a refund was only noticed on a
subscription's latest order. Reconciliation now looks up the order
(`orders.get`) of each paid production sale from the last 60 days and records a
refund when its state is `REFUNDED`. With reconciliation off, or for a refund
made later than that, it is still missed.

## Known gaps

1. **`pendingRefundReviewNotification` is not answered or stored.** Google
   sends it when a chargeback needs the developer's review, and wants an answer
   through `orders.reviewrefund` within 24 hours. The webhook logs a warning
   with the order ID and answers 200.
2. **`testNotification` ignored.** Intentional (console test notifications);
   same code path as above.
3. **`is_test_purchase` message attribute not read.** It is only sent when a
   dedicated license-test topic is set. The API's answer is used instead.
4. **Partial refunds don't reduce revenue.** Quantity-based ones are notified
   and skipped; reconciliation doesn't ask for them
   (`includeQuantityBasedPartialRefund` is not sent), and its `voidedQuantity`
   check is only a safeguard. Google documents no notification for refunds by
   amount, made in the Play Console; they show only in the order
   (`PARTIALLY_REFUNDED`).
5. **Purchases are never acknowledged.** Google refunds a purchase that isn't
   acknowledged within three days, so the app or its backend has to do it.
6. **`purchases.productsv2`** is what Google's one-time purchase guide now uses.
   `products.get` still exists and isn't marked deprecated.

## Reconciliation specifics

- `endForgottenSubscription` relies on Google's documented token lifetime: valid
  until 60 days after the subscription expires.
- The `..N` renewal order-ID enumeration is a Wildberry heuristic; this audit
  found no Google page to confirm it.
- The documented webhook answer table (200/400/401/404/500 semantics, nothing
  stored on 500 so Pub/Sub redelivers) matches `webhooks/google.ts`. Pub/Sub
  redelivers after every answer that isn't a success, 400 included.
