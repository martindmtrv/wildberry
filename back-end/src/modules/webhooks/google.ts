import crypto from 'crypto';
import { Router } from 'express';
import { parseGooglePush, verifyGooglePush } from '../../utils/googleVerify';
import { processGoogleNotification, toGoogleEvent } from './googleService';
import { googleEnabled } from '../../utils/googleAuth';
import Logger from '../../utils/Logger';

const router = Router();

/** A stable id for a message Pub/Sub delivered without one */
function payloadId(payload: Record<string, any>): string {
  const hash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return `payload:${hash}`;
}

/**
 * Google Play real-time developer notifications webhook endpoint.
 * Receives Pub/Sub push messages and processes them, mirroring the Apple
 * endpoint: verify, store once, answer 200, forward after.
 */
router.post('/', async (req, res) => {
  if (!googleEnabled()) {
    // Without a service account this deployment never asked for Google, so
    // refuse rather than process traffic it cannot trust on its own terms
    Logger.error('A Google webhook arrived but Google Play is not configured');
    return res.status(404).json({ error: 'Google Play webhooks are not enabled' });
  }

  // The token's audience comes from configuration only; a request header can
  // never pick which audience this endpoint accepts
  const ok = await verifyGooglePush(req.headers.authorization);
  if (!ok) {
    Logger.error(`Rejected an unverified Google webhook from ${req.ip}`);
    return res.status(401).json({ error: 'Invalid push authentication' });
  }

  // A Pub/Sub message must be decodable. Pub/Sub redelivers a refused one too,
  // until its retention runs out
  let message;
  try {
    message = parseGooglePush(req.body);
  } catch (error: any) {
    Logger.error(`Rejected a malformed Google webhook from ${req.ip}: ${error.message}`);
    return res.status(400).json({ error: 'Malformed push message' });
  }

  const event = toGoogleEvent(message.payload);
  if (!event) {
    const review = message.payload.pendingRefundReviewNotification;
    if (review && typeof review === 'object') {
      // Wildberry can't answer it, but the developer has only a day to
      Logger.warn(
        `Google asks for a review of a chargeback of order ${review.orderId ?? '(unknown)'} for ` +
          `${message.payload.packageName}; answer within 24 hours with the Play API's orders.reviewrefund`
      );
      return res.status(200).send();
    }
    // A console test notification, or a kind we don't know yet; neither is
    // stored, and Pub/Sub stops retrying once we answer 200
    Logger.info(
      `Ignoring a Google push with no storable notification (${message.messageId})`
    );
    return res.status(200).send();
  }

  const messageId = message.messageId || payloadId(message.payload);

  try {
    const isNew = await processGoogleNotification(messageId, event, message.payload);
    res.status(200).send();
    if (isNew) {
      // Apprise forwarding for Google notifications lands with the categories
      // work item; until then only Apple notifications are passed on
      Logger.info(`Stored new Google notification ${event.type} for ${event.packageName}`);
    }
  } catch (error: any) {
    Logger.error(`Failed to process Google notification ${messageId}:`, error);
    res.status(500).json({ error: 'Failed to process notification' });
  }
});

export default router;