import { Router } from 'express';
import { verifyNotification, VerifiedNotification } from '../../utils/jwsVerify';
import { processAppleNotification } from './appleService';
import { forwardNotification } from '../../services/apprise';
import Logger from '../../utils/Logger';

const router = Router();

/**
 * Apple App Store Server Notifications webhook endpoint
 * Receives and processes notifications from Apple
 */
router.post('/', async (req, res) => {
  const { signedPayload } = req.body ?? {};

  if (typeof signedPayload !== 'string' || !signedPayload) {
    Logger.error('Missing signedPayload in Apple webhook request');
    return res.status(400).json({ error: 'Missing signedPayload' });
  }

  // Verify the signature before anything in the payload is acted on
  let notification: VerifiedNotification;
  try {
    notification = await verifyNotification(signedPayload);
  } catch (error: any) {
    Logger.error(`Rejected Apple webhook from ${req.ip}: ${error.message}`);
    return res.status(401).json({ error: 'Invalid signedPayload' });
  }

  // Apple takes 200 as delivered and retries anything else (five times over
  // about three days), so only answer 200 once the notification is stored.
  // A notification it sends again is recognised and answered 200 untouched.
  try {
    const isNew = await processAppleNotification(notification);
    res.status(200).send();
    // Passed on after Apple has its answer, and only the first time
    if (isNew) {
      void forwardNotification(notification);
    }
  } catch (error: any) {
    Logger.error(`Failed to process Apple notification ${notification.notificationUUID}:`, error);
    res.status(500).json({ error: 'Failed to process notification' });
  }
});

export default router;
