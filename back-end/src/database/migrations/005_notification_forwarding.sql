-- Settings changed from the dashboard, one JSON document per key
CREATE TABLE settings (
    key VARCHAR(100) PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Whether a notification was passed on (to Apprise), and why not if it failed
ALTER TABLE apple_notifications ADD COLUMN forwarded_at TIMESTAMP;
ALTER TABLE apple_notifications ADD COLUMN forward_error TEXT;
