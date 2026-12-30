import { Router } from 'express';
import appleRoutes from './apple';
import googleRoutes from './google';

const router = Router();

router.use('/apple', appleRoutes)
// Google Play notifications, off until GOOGLE_SERVICE_ACCOUNT_JSON is set
router.use('/google', googleRoutes);

export default router;
