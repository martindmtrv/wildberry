-- What a sale counts for in the revenue figures: the price set on its
-- product when it came in, in the product's currency, whatever was really
-- charged and in which currency. Editing a product can apply its new price
-- to the sales since a date.
ALTER TABLE transactions ADD COLUMN normalized_amount DECIMAL(10,2);
ALTER TABLE subscriptions ADD COLUMN normalized_amount DECIMAL(10,2);

-- The sales already here take their product's price as it is now. A free
-- one (a trial) counts for nothing, and one whose product is gone for what
-- was charged.
UPDATE transactions t SET normalized_amount = CASE WHEN t.amount = 0 THEN 0 ELSE p.price END
FROM products p WHERE p.id = t.product_id;
UPDATE transactions SET normalized_amount = amount WHERE normalized_amount IS NULL;

UPDATE subscriptions s SET normalized_amount = CASE WHEN s.amount = 0 THEN 0 ELSE p.price END
FROM products p WHERE p.id = s.product_id;
UPDATE subscriptions SET normalized_amount = amount WHERE normalized_amount IS NULL;
