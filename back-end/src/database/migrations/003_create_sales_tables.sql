-- The tables the analytics queries read from
CREATE TABLE transactions (
    id SERIAL PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
    store_transaction_id VARCHAR(255) UNIQUE,
    -- subscription, one_time or refund
    type VARCHAR(50) NOT NULL,
    amount DECIMAL(10,2) NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'USD',
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_transactions_created_at ON transactions(created_at);

CREATE TABLE subscriptions (
    id SERIAL PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
    -- active, churned or recovered
    status VARCHAR(50) NOT NULL DEFAULT 'active',
    -- month or year
    interval VARCHAR(20) NOT NULL DEFAULT 'month',
    amount DECIMAL(10,2) NOT NULL,
    -- upgrade or downgrade, when the subscription changed plan
    change_type VARCHAR(50),
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_subscriptions_created_at ON subscriptions(created_at);
