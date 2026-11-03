import { Router } from 'express';
import { authenticateJWT, requirePermission } from '../../middleware/auth.middleware';
import { createAuditMiddleware } from '../../middleware/audit.middleware';
import { query } from '../../database';
import { ApiResponse } from '../../types/api.types';
import { CATEGORIES, getForwardSettings, saveForwardSettings, sendApprise } from '../../services/apprise';

const router = Router();

// List the App Store notifications received, newest first
router.get('/',
    authenticateJWT,
    requirePermission('read:notifications'),
    async (req, res) => {
        try {
            const page = parseInt(req.query.page as string) || 1;
            const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);

            const result = await query(
                `SELECT notification_uuid, notification_type, subtype, environment, bundle_id,
                        transaction_id, original_transaction_id, product_id, received_at, forwarded_at, forward_error,
                        payload->'transaction'->>'price' AS price,
                        payload->'transaction'->>'currency' AS currency,
                        payload->'transaction'->>'storefront' AS storefront,
                        payload->'transaction'->>'inAppOwnershipType' AS ownership
                 FROM apple_notifications
                 ORDER BY received_at DESC
                 LIMIT $1 OFFSET $2`,
                [limit, (page - 1) * limit]
            );
            const count = await query('SELECT COUNT(*) as count FROM apple_notifications');

            const response: ApiResponse = {
                success: true,
                data: result.rows.map(row => ({
                    id: row.notification_uuid,
                    type: row.notification_type,
                    subtype: row.subtype,
                    environment: row.environment,
                    bundleId: row.bundle_id,
                    transactionId: row.transaction_id,
                    originalTransactionId: row.original_transaction_id,
                    // Apple gives prices in thousandths of the currency unit
                    price: row.price === null ? null : Number(row.price) / 1000,
                    currency: row.currency,
                    storefront: row.storefront,
                    // PURCHASED, or FAMILY_SHARED for a family member's copy,
                    // which is no charge
                    ownership: row.ownership,
                    productId: row.product_id,
                    receivedAt: row.received_at,
                    forwardedAt: row.forwarded_at,
                    forwardError: row.forward_error
                })),
                meta: { page, limit, total: Number(count.rows[0].count) }
            };

            res.json(response);
        } catch (error) {
            console.error('Error listing notifications:', error);
            res.status(500).json({
                success: false,
                error: { code: 'SERVER_ERROR', message: 'Failed to list notifications' }
            });
        }
    }
);

// Get the Apprise forwarding settings
router.get('/forwarding',
    authenticateJWT,
    requirePermission('manage:settings'),
    async (req, res) => {
        try {
            const response: ApiResponse = {
                success: true,
                data: { ...(await getForwardSettings()), availableCategories: Object.keys(CATEGORIES) }
            };
            res.json(response);
        } catch (error) {
            console.error('Error getting forwarding settings:', error);
            res.status(500).json({
                success: false,
                error: { code: 'SERVER_ERROR', message: 'Failed to get forwarding settings' }
            });
        }
    }
);

// Update the Apprise forwarding settings
router.put('/forwarding',
    authenticateJWT,
    requirePermission('manage:settings'),
    createAuditMiddleware({ action: 'UPDATE', entityType: 'notification_forwarding' }),
    async (req, res) => {
        try {
            const response: ApiResponse = { success: true, data: await saveForwardSettings(req.body ?? {}) };
            res.json(response);
        } catch (error: any) {
            res.status(400).json({
                success: false,
                error: { code: 'INVALID_REQUEST', message: error.message }
            });
        }
    }
);

// Send a test message to the Apprise URL in the request, saved or not
router.post('/forwarding/test',
    authenticateJWT,
    requirePermission('manage:settings'),
    async (req, res) => {
        const { url, tag } = req.body ?? {};
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
            return res.status(400).json({
                success: false,
                error: { code: 'INVALID_REQUEST', message: 'The Apprise URL must start with http:// or https://' }
            });
        }
        try {
            await sendApprise({ url, tag: typeof tag === 'string' ? tag : '' }, {
                title: 'Wildberry: Test message',
                body: 'App Store notifications will be sent here.',
                type: 'info'
            });
            res.json({ success: true });
        } catch (error: any) {
            res.status(502).json({
                success: false,
                error: { code: 'APPRISE_ERROR', message: error.message }
            });
        }
    }
);

export default router;
