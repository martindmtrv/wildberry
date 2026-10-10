import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { query } from '.';
import { getRow } from './utils';

/**
 * Creates the first dashboard user from ADMIN_USERNAME and ADMIN_PASSWORD
 * when there are no users yet. There is no sign-up route, so this is the
 * only way to get a login.
 */
export async function ensureAdminUser() {
    const username = process.env.ADMIN_USERNAME;
    const password = process.env.ADMIN_PASSWORD;
    if (!username || !password) return;

    const existing = await query('SELECT COUNT(*) as count FROM users');
    if (Number(getRow(existing).count) > 0) return;

    await query(
        `INSERT INTO users (username, password_hash, role) VALUES ($1, $2, 'admin')`,
        [username, await bcrypt.hash(password, 10)]
    );
    console.log(`Created admin user ${username}`);
}

// A fixed seed, so every run produces the same demo data
function randomSource(seed: number) {
    return () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
    };
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Fills an empty database with made-up apps, products, customers and 90
 * days of sales, to show the dashboard with data. Does nothing once any app
 * exists.
 */
export async function seedDemoData() {
    const existing = await query('SELECT COUNT(*) as count FROM apps');
    if (Number(getRow(existing).count) > 0) return;

    const random = randomSource(42);
    const insert = async (sql: string, params: unknown[]) => getRow(await query(sql, params)).id;

    const apps = [
        { name: 'Hotline', bundleId: 'com.example.hotline', description: 'Alarms for the notifications that matter' },
        { name: 'Tally', bundleId: 'com.example.tally', description: 'Habit counter' },
    ];
    const plans = [
        { suffix: 'Pro Monthly', type: 'subscription', price: 2.99, interval: 'month', trial: '7 days', weight: 0.6 },
        { suffix: 'Pro Yearly', type: 'subscription', price: 19.99, interval: 'year', trial: '7 days', weight: 0.25 },
        { suffix: 'Pro Lifetime', type: 'non_consumable', price: 39.99, interval: null, trial: null, weight: 0.15 },
    ];

    let customerNumber = 0;
    for (const [appIndex, app] of apps.entries()) {
        const appId = await insert(
            `INSERT INTO apps (name, bundle_id, platform, description) VALUES ($1, $2, 'ios', $3) RETURNING id`,
            [app.name, app.bundleId, app.description]
        );

        const productIds: number[] = [];
        for (const plan of plans) {
            productIds.push(await insert(
                `INSERT INTO products (name, app_id, type, price, currency, trial_period, description, store_product_id)
                 VALUES ($1, $2, $3, $4, 'USD', $5, $6::text, $6::text) RETURNING id`,
                [`${app.name} ${plan.suffix}`, appId, plan.type, plan.price, plan.trial, `${app.bundleId}.${plan.suffix.toLowerCase().replace(/ /g, '.')}`]
            ));
        }

        const entitlementId = await insert(
            `INSERT INTO entitlements (name, app_id, description, features) VALUES ('pro', $1, $2, $3) RETURNING id`,
            [appId, `Everything in ${app.name} Pro`, ['unlimited_items', 'custom_sounds', 'icloud_sync']]
        );
        const offeringId = await insert(
            `INSERT INTO offerings (name, app_id, description) VALUES ('default', $1, 'The paywall shown to new users') RETURNING id`,
            [appId]
        );
        for (const productId of productIds) {
            await query('INSERT INTO offering_products (offering_id, product_id) VALUES ($1, $2)', [offeringId, productId]);
        }
        await query('INSERT INTO offering_entitlements (offering_id, entitlement_id) VALUES ($1, $2)', [offeringId, entitlementId]);

        await query(
            `INSERT INTO api_keys (key_value, name, app_id, type, permissions) VALUES ($1, $2, $3, 'public', $4)`,
            [`pub_${crypto.randomBytes(24).toString('base64url')}`, `${app.name} iOS SDK`, appId, ['read:products', 'read:offerings']]
        );

        // The first app sells about three times as much as the second
        const customers = appIndex === 0 ? 90 : 30;
        for (let i = 0; i < customers; i++) {
            customerNumber++;
            const firstSeen = new Date(Date.now() - random() * 90 * DAY);
            const customerId = await insert(
                `INSERT INTO customers (app_user_id, first_seen) VALUES ($1, $2) RETURNING id`,
                [`demo-user-${String(customerNumber).padStart(4, '0')}`, firstSeen]
            );

            let pick = random();
            const planIndex = plans.findIndex((plan) => (pick -= plan.weight) < 0);
            const plan = plans[planIndex];
            const productId = productIds[planIndex];
            const charge = (type: string, at: Date) =>
                query(
                    `INSERT INTO transactions (app_id, customer_id, product_id, store_transaction_id, type, amount, normalized_amount, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $6, $7)`,
                    [appId, customerId, productId, `demo-${crypto.randomUUID()}`, type, plan.price, at]
                );

            if (plan.type !== 'subscription') {
                await charge('one_time', firstSeen);
                if (random() < 0.05) await charge('refund', new Date(firstSeen.getTime() + DAY));
                continue;
            }

            // One charge per period since the purchase, until the customer churns
            const period = plan.interval === 'month' ? 30 * DAY : 365 * DAY;
            let churned = false;
            for (let at = firstSeen.getTime(); at < Date.now() && !churned; at += period) {
                await charge('subscription', new Date(at));
                churned = random() < 0.15;
            }
            const roll = random();
            await query(
                `INSERT INTO subscriptions (app_id, customer_id, product_id, status, interval, amount, normalized_amount, change_type, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8)`,
                [
                    appId, customerId, productId,
                    churned ? (roll < 0.2 ? 'recovered' : 'churned') : 'active',
                    plan.interval, plan.price,
                    roll > 0.9 ? (plan.interval === 'year' ? 'upgrade' : 'downgrade') : null,
                    firstSeen,
                ]
            );
        }

        const admin = await query('SELECT id FROM users ORDER BY id LIMIT 1');
        for (const [action, entityType] of [['CREATE', 'app'], ['CREATE', 'product'], ['CREATE', 'offering'], ['CREATE', 'api_key']]) {
            await query(
                `INSERT INTO audit_logs (user_id, app_id, action, entity_type, entity_id, details, ip_address, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, '127.0.0.1', $7)`,
                [admin.rows[0]?.id ?? null, appId, action, entityType, String(appId), { success: true }, new Date(Date.now() - random() * 30 * DAY)]
            );
        }

        // A few recent notifications, as if the webhook had received them
        const recent: [string, string | null, string][] = [
            ['SUBSCRIBED', 'INITIAL_BUY', 'pro.monthly'],
            ['DID_RENEW', null, 'pro.monthly'],
            ['DID_CHANGE_RENEWAL_STATUS', 'AUTO_RENEW_DISABLED', 'pro.yearly'],
            ['ONE_TIME_CHARGE', null, 'pro.lifetime'],
            ['REFUND', null, 'pro.monthly'],
        ];
        for (const [type, subtype, product] of recent) {
            const transactionId = String(Math.floor(2e15 + random() * 1e12));
            await query(
                `INSERT INTO apple_notifications (
                    notification_uuid, notification_type, subtype, environment, bundle_id,
                    original_transaction_id, transaction_id, product_id, payload, received_at
                 ) VALUES ($1, $2, $3, 'Production', $4, $5, $5, $6, $7, $8)`,
                [crypto.randomUUID(), type, subtype, app.bundleId, transactionId, `${app.bundleId}.${product}`, JSON.stringify({ demo: true }), new Date(Date.now() - random() * 3 * DAY)]
            );
        }
    }
    console.log('Seeded demo data');
}
