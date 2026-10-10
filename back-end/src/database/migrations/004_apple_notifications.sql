-- Every verified App Store Server Notification, once: the primary key is
-- what makes a notification Apple sends again a no-op
CREATE TABLE apple_notifications (
    notification_uuid VARCHAR(64) PRIMARY KEY,
    notification_type VARCHAR(64) NOT NULL,
    subtype VARCHAR(64),
    environment VARCHAR(20),
    bundle_id VARCHAR(255),
    original_transaction_id VARCHAR(255),
    transaction_id VARCHAR(255),
    product_id VARCHAR(255),
    -- The decoded notification, with its transaction and renewal info
    payload JSONB NOT NULL,
    signed_at TIMESTAMP,
    received_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_apple_notifications_received_at ON apple_notifications(received_at);
CREATE INDEX idx_apple_notifications_original_transaction_id ON apple_notifications(original_transaction_id);

-- The store's product identifier, which is what a notification names
ALTER TABLE products ADD COLUMN store_product_id VARCHAR(255);
CREATE UNIQUE INDEX idx_products_store_product_id ON products(app_id, store_product_id);

-- One subscription row per original transaction, kept up to date
ALTER TABLE subscriptions ADD COLUMN store_original_transaction_id VARCHAR(255) UNIQUE;
ALTER TABLE subscriptions ADD COLUMN will_renew BOOLEAN;
ALTER TABLE subscriptions ADD COLUMN expires_at TIMESTAMP;
ALTER TABLE subscriptions ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT NOW();

ALTER TABLE transactions ADD COLUMN environment VARCHAR(20);
ALTER TABLE subscriptions ADD COLUMN environment VARCHAR(20);
