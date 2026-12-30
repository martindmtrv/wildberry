import Logger from './utils/Logger';
import { port, googleReconcileIntervalMs } from './config';
import { scheduleGoogleReconciliation } from './services/googleReconcile';
import { googleEnabled } from './utils/googleAuth';
import app from './app';
import { initializeDatabase } from './database/init';
import { ensureAdminUser, seedDemoData } from './database/seed';

async function startServer() {
  try {
    await initializeDatabase();
    await ensureAdminUser();
    if (process.env.SEED_DEMO_DATA === 'true') {
      await seedDemoData();
    }

    app
      .listen(port, () => {
        console.log(`server running on port : ${port}`);
        Logger.info(`server running on port : ${port}`);
      })
      .on('error', (e: unknown) => Logger.error(e));

    // The pull side of Google Play: RTDN can be missed, so periodically re-check
    // known subscriptions and purchases against the Developer API. Manual-only
    // when no interval is configured.
    if (googleEnabled() && googleReconcileIntervalMs) {
      await scheduleGoogleReconciliation(googleReconcileIntervalMs).catch((error) =>
        Logger.error('Google reconciliation could not be scheduled:', error)
      );
    }
  } catch (error) {
    Logger.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();
