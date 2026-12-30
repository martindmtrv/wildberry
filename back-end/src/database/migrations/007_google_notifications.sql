-- Every verified Google Play real-time developer notification, once.
-- message_id is the Pub/Sub envelope's id, which makes a redelivery of the
-- same event a no-op, mirroring apple_notifications' notification_uuid.
CREATE TABLE google_notifications (
    message_id VARCHAR(255) PRIMARY KEY,
    -- "SUBSCRIPTION_*" or "ONE_TIME_PRODUCT_*"; what Google calls the event
    notification_type VARCHAR(64) NOT NULL,
    -- The subscription's numeric type when present, as a string
    notification_subtype VARCHAR(16),
    package_name VARCHAR(255),
    -- Play's per-purchase token; identifies a purchase across notifications
    purchase_token TEXT,
    order_id VARCHAR(255),
    product_id VARCHAR(255),
    payload JSONB NOT NULL,
    event_time TIMESTAMP,
    received_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_google_notifications_received_at ON google_notifications(received_at);
CREATE INDEX idx_google_notifications_purchase_token ON google_notifications(purchase_token);

-- Reconciliation and "has this subscription been checked against Google"
-- bookkeeping lives here; RTDN alone can be missed or arrive out of order
ALTER TABLE subscriptions ADD COLUMN last_verified_at TIMESTAMP;

-- The purchase this one replaced, in a plan change or a new signup. Google can
-- go on calling the old one canceled with paid time left, which would count
-- as active, and it may only become known here after its replacement
ALTER TABLE subscriptions ADD COLUMN linked_purchase_token TEXT;
CREATE INDEX idx_subscriptions_linked_purchase_token ON subscriptions(linked_purchase_token);

-- Until now Apple's notifications found their app by its identifier alone.
-- They are about to look for the iOS one, so an app that has had any becomes
-- that, whatever it was created as; otherwise its sales would go on in a
-- second app.
UPDATE apps SET platform = 'ios'
WHERE platform != 'ios' AND bundle_id IN (SELECT bundle_id FROM apple_notifications);
UPDATE apps SET platform = LOWER(platform)
WHERE platform != LOWER(platform) AND LOWER(platform) IN ('ios', 'android', 'web');

-- One identifier can be an iOS app and an Android app, each with its own sales
ALTER TABLE apps DROP CONSTRAINT apps_bundle_id_key;
ALTER TABLE apps ADD CONSTRAINT apps_bundle_id_platform_key UNIQUE (bundle_id, platform);

-- Google sets no limit on a purchase token's length, and these hold tokens
ALTER TABLE customers ALTER COLUMN app_user_id TYPE TEXT;
ALTER TABLE subscriptions ALTER COLUMN store_original_transaction_id TYPE TEXT;
ALTER TABLE transactions ALTER COLUMN store_transaction_id TYPE TEXT;
