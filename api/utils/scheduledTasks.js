import cron from 'node-cron';
import Operation from '../models/finalcosting.model.js';
import { syncMetaLeads } from '../services/metaLeadSync.service.js';
import { syncAllAccounts } from '../services/imapService.js';
import { applyPendingDeactivationAbsences } from './accountDeactivation.js';
import { startStoryCleanup } from '../services/storyCleanup.service.js';

/**
 * Deletes old non-converted operations (older than 10 days)
 * Preserves all converted operations regardless of age
 */
export const deleteOldNonConvertedOperations = async () => {
  try {
    const tenDaysAgo = new Date();
    tenDaysAgo.setDate(tenDaysAgo.getDate() - 10);

    const deleteResult = await Operation.deleteMany({
      $or: [
        { converted: { $ne: true } },
        { converted: { $exists: false } }
      ],
      createdAt: { $lt: tenDaysAgo }
    });

    console.log(`✅ Scheduled cleanup: Deleted ${deleteResult.deletedCount} old non-converted operations (cutoff: ${tenDaysAgo.toISOString()})`);
    return {
      success: true,
      deletedCount: deleteResult.deletedCount,
      cutoffDate: tenDaysAgo.toISOString()
    };
  } catch (error) {
    console.error('❌ Error in scheduled cleanup of old operations:', error);
    return { success: false, error: error.message };
  }
};

/**
 * Schedule Meta lead sync to run once, then again 15 minutes after each run.
 */
const META_LEAD_SYNC_INTERVAL_MS = 15 * 60 * 1000;

const scheduleMetaLeadSync = () => {
  const scheduleNext = () => {
    setTimeout(async () => {
      try {
        const result = await syncMetaLeads();
        if (result?.reason === 'already_running' || result?.reason === 'lock_not_acquired') {
          console.log(`⏭️  Scheduled Meta sync skipped: ${result.reason}`);
        }
      } catch (err) {
        console.error('❌ Meta lead sync scheduled run error:', err);
      }
      scheduleNext();
    }, META_LEAD_SYNC_INTERVAL_MS);
  };

  scheduleNext();
};

/**
 * Initialize scheduled tasks
 */
export const initializeScheduledTasks = () => {
  let webmailPolling = false;

  const runDeactivationSweep = () => {
    applyPendingDeactivationAbsences().catch((err) => {
      console.error('❌ Account deactivation attendance sweep error:', err);
    });
  };

  // Office-hours deactivation: more than 3 hours on → that day's attendance absent.
  runDeactivationSweep();
  cron.schedule('*/1 * * * *', runDeactivationSweep);

  // Expired stories: remove the story, its Firebase files, and its storyViews.
  startStoryCleanup();

  // Meta (FB/Instagram) lead sync — runs every 15 minutes after the previous run
  scheduleMetaLeadSync();

  // Webmail IMAP poll — every 60 seconds (with overlap guard)
  cron.schedule('*/1 * * * *', async () => {
    if (webmailPolling) {
      console.log('⏭️  Webmail poll skipped (previous cycle still running)');
      return;
    }
    webmailPolling = true;
    const t0 = Date.now();
    try {
      const result = await syncAllAccounts({ concurrency: 5 });
      if (result.synced > 0 || result.total > 0) {
        console.log(`📬 Webmail poll: ${result.synced} new emails across ${result.total} accounts (${Date.now() - t0}ms)`);
      }
    } catch (err) {
      console.error('❌ Webmail poll error:', err.message);
    } finally {
      webmailPolling = false;
    }
  });


};
