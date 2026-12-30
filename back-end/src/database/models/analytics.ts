import { DbClient, query } from '..';
import { reportingConfig } from '../../config';
import { DateRangeQuery, AnalyticsQuery } from '../../types/api.types';
import { getRow, getRows } from '../utils';

export interface OverviewStats {
    totalRevenue: number;
    activeSubscriptions: number;
    newCustomers: number;
    churnRate: number;
    mrr: number;
    arr: number;
}

export interface RevenueMetrics {
    date: string;
    revenue: number;
    subscriptions: number;
    oneTimeRevenue: number;
    refunds: number;
    netRevenue: number;
}

export interface SubscriptionMetrics {
    totalSubscribers: number;
    activeSubscribers: number;
    churned: number;
    recovered: number;
    upgrades: number;
    downgrades: number;
    averageRevenue: number;
    lifetimeValue: number;
}

// Sandbox purchases are recorded like any other but are test purchases
// nobody paid for, so no figure counts them. Rows from before the environment
// was recorded have none and count as real.
const LIVE = "environment IS DISTINCT FROM 'Sandbox'";

/** The one currency the figures are in: the products' prices, which they sum, should be too */
export async function getReportingCurrency(client: Pick<DbClient, 'query'> = { query }): Promise<string> {
    if (reportingConfig.currency) return reportingConfig.currency;
    const result = await client.query(
        `SELECT p.currency FROM transactions t JOIN products p ON p.id = t.product_id
         WHERE t.${LIVE}
         GROUP BY p.currency ORDER BY COUNT(*) DESC, p.currency LIMIT 1`
    );
    return result.rows[0]?.currency || 'USD';
}

export async function getOverviewStats(params: DateRangeQuery): Promise<OverviewStats> {
    const { startDate, endDate, appId } = params;

    // Base conditions for queries
    const conditions = ['created_at BETWEEN $1 AND $2', LIVE];
    const queryParams = [startDate, endDate];
    
    if (appId) {
        conditions.push('app_id = $3');
        queryParams.push(appId);
    }

    const whereClause = conditions.join(' AND ');

    // Get total revenue
    const revenueResult = await query(
        `SELECT COALESCE(SUM(normalized_amount), 0) as total_revenue
         FROM transactions
         WHERE ${whereClause}`,
        queryParams
    );

    // Get subscription metrics
    const subscriptionResult = await query(
        `SELECT 
            COUNT(DISTINCT customer_id) as active_subscriptions,
            COUNT(DISTINCT CASE WHEN created_at BETWEEN $1 AND $2 THEN customer_id END) as new_customers,
            COALESCE(
                NULLIF(
                    COUNT(DISTINCT CASE WHEN status = 'churned' THEN customer_id END)::float / 
                    NULLIF(COUNT(DISTINCT customer_id), 0), 
                    0
                ) * 100,
                0
            ) as churn_rate
         FROM subscriptions
         WHERE ${whereClause}`,
        queryParams
    );

    // Get MRR and ARR
    const recurringResult = await query(
        `SELECT 
            COALESCE(SUM(CASE WHEN interval = 'month' THEN normalized_amount ELSE normalized_amount/12 END), 0) as mrr
         FROM subscriptions
         WHERE status = 'active' AND ${whereClause}`,
        queryParams
    );

    return {
        totalRevenue: parseFloat(getRow(revenueResult).total_revenue),
        activeSubscriptions: parseInt(getRow(subscriptionResult).active_subscriptions),
        newCustomers: parseInt(getRow(subscriptionResult).new_customers),
        churnRate: parseFloat(getRow(subscriptionResult).churn_rate),
        mrr: parseFloat(getRow(recurringResult).mrr),
        arr: parseFloat(getRow(recurringResult).mrr) * 12
    };
}

export async function getRevenueMetrics(params: AnalyticsQuery): Promise<RevenueMetrics[]> {
    const { startDate, endDate, appId, interval = 'day' } = params;

    const timeGroup = interval === 'month' ? 
        'DATE_TRUNC(\'month\', created_at)' :
        interval === 'week' ?
        'DATE_TRUNC(\'week\', created_at)' :
        'DATE_TRUNC(\'day\', created_at)';

    const conditions = ['created_at BETWEEN $1 AND $2', LIVE];
    const queryParams = [startDate, endDate];
    
    if (appId) {
        conditions.push('app_id = $3');
        queryParams.push(appId);
    }

    const whereClause = conditions.join(' AND ');

    const result = await query(
        `SELECT 
            ${timeGroup} as date,
            COALESCE(SUM(normalized_amount), 0) as revenue,
            COUNT(DISTINCT CASE WHEN type = 'subscription' THEN id END) as subscriptions,
            COALESCE(SUM(CASE WHEN type = 'one_time' THEN normalized_amount ELSE 0 END), 0) as one_time_revenue,
            COALESCE(SUM(CASE WHEN type = 'refund' THEN normalized_amount ELSE 0 END), 0) as refunds,
            COALESCE(SUM(CASE WHEN type != 'refund' THEN normalized_amount ELSE -normalized_amount END), 0) as net_revenue
         FROM transactions
         WHERE ${whereClause}
         GROUP BY ${timeGroup}
         ORDER BY date ASC`,
        queryParams
    );

    return getRows(result).map(row => ({
        date: row.date,
        revenue: parseFloat(row.revenue),
        subscriptions: parseInt(row.subscriptions),
        oneTimeRevenue: parseFloat(row.one_time_revenue),
        refunds: parseFloat(row.refunds),
        netRevenue: parseFloat(row.net_revenue)
    }));
}

export interface DashboardSummary {
    /** total: net revenue in the range; allTime: net revenue ever */
    revenue: { total: number; allTime: number; currency: string; data: { date: string; amount: number }[] };
    subscriptions: { active: number; canceled: number; total: number };
    apps: { total: number; active: number };
}

export interface RecentSale {
    id: string;
    user: { name: string; email: string };
    product: { name: string; price: number; currency: string };
    purchasedAt: string;
}

/**
 * The figures the dashboard's cards and revenue chart show: net revenue per
 * day in the range, counting each sale as its product's price, and
 * subscription and app counts.
 */
export async function getDashboardSummary(params: DateRangeQuery): Promise<DashboardSummary> {
    const revenue = await getRevenueMetrics(params);

    const allTimeResult = await query(
        `SELECT COALESCE(SUM(CASE WHEN type != 'refund' THEN normalized_amount ELSE -normalized_amount END), 0) as net_revenue
         FROM transactions
         WHERE ${LIVE}${params.appId ? ' AND app_id = $1' : ''}`,
        params.appId ? [params.appId] : []
    );
    const subscriptionResult = await query(
        `SELECT
            COUNT(*) FILTER (WHERE status IN ('active', 'recovered')) as active,
            COUNT(*) FILTER (WHERE status = 'churned') as canceled,
            COUNT(*) as total
         FROM subscriptions
         WHERE ${LIVE}`
    );
    const appResult = await query(
        `SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE status = 'active') as active FROM apps`
    );

    return {
        revenue: {
            total: revenue.reduce((sum, day) => sum + day.netRevenue, 0),
            allTime: parseFloat(getRow(allTimeResult).net_revenue),
            currency: await getReportingCurrency(),
            data: revenue.map(day => ({ date: day.date, amount: day.netRevenue }))
        },
        subscriptions: {
            active: Number(getRow(subscriptionResult).active),
            canceled: Number(getRow(subscriptionResult).canceled),
            total: Number(getRow(subscriptionResult).total)
        },
        apps: {
            total: Number(getRow(appResult).total),
            active: Number(getRow(appResult).active)
        }
    };
}

export async function getRecentSales(limit: number = 5): Promise<RecentSale[]> {
    const result = await query(
        `SELECT t.id, t.amount, t.currency, t.created_at,
                c.app_user_id, a.name as app_name, p.name as product_name
         FROM transactions t
         JOIN customers c ON c.id = t.customer_id
         JOIN apps a ON a.id = t.app_id
         LEFT JOIN products p ON p.id = t.product_id
         WHERE t.type != 'refund' AND t.${LIVE}
         ORDER BY t.created_at DESC
         LIMIT $1`,
        [limit]
    );

    // The App Store shares no name or email, so a sale is labelled with the
    // customer's app user ID and the app it was made in
    return getRows(result).map(row => ({
        id: row.id.toString(),
        user: { name: row.app_user_id, email: row.app_name },
        product: {
            name: row.product_name || 'Unknown product',
            price: parseFloat(row.amount),
            currency: row.currency
        },
        purchasedAt: row.created_at
    }));
}

export async function getSubscriptionMetrics(params: DateRangeQuery): Promise<SubscriptionMetrics> {
    const { startDate, endDate, appId } = params;

    const conditions = ['created_at BETWEEN $1 AND $2', LIVE];
    const queryParams = [startDate, endDate];
    
    if (appId) {
        conditions.push('app_id = $3');
        queryParams.push(appId);
    }

    const whereClause = conditions.join(' AND ');

    const result = await query(
        `WITH metrics AS (
            SELECT 
                COUNT(DISTINCT customer_id) as total_subscribers,
                COUNT(DISTINCT CASE WHEN status = 'active' THEN customer_id END) as active_subscribers,
                COUNT(DISTINCT CASE WHEN status = 'churned' THEN customer_id END) as churned,
                COUNT(DISTINCT CASE WHEN status = 'recovered' THEN customer_id END) as recovered,
                COUNT(DISTINCT CASE WHEN change_type = 'upgrade' THEN id END) as upgrades,
                COUNT(DISTINCT CASE WHEN change_type = 'downgrade' THEN id END) as downgrades,
                COALESCE(AVG(normalized_amount), 0) as average_revenue,
                COALESCE(
                    SUM(normalized_amount) / NULLIF(COUNT(DISTINCT customer_id), 0),
                    0
                ) as lifetime_value
            FROM subscriptions
            WHERE ${whereClause}
        )
        SELECT *
        FROM metrics`,
        queryParams
    );

    return {
        totalSubscribers: parseInt(getRow(result).total_subscribers),
        activeSubscribers: parseInt(getRow(result).active_subscribers),
        churned: parseInt(getRow(result).churned),
        recovered: parseInt(getRow(result).recovered),
        upgrades: parseInt(getRow(result).upgrades),
        downgrades: parseInt(getRow(result).downgrades),
        averageRevenue: parseFloat(getRow(result).average_revenue),
        lifetimeValue: parseFloat(getRow(result).lifetime_value)
    };
}
