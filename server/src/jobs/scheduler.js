import cron from 'node-cron';
import {
  runMidnightBillingJob,
  enforceExpiredPppoeAccounts,
} from '../services/renewalService.js';
import { enforceHotspotPlans } from '../services/hotspotService.js';
import { runExpiryReminderSmsJob } from '../services/expiryReminderSmsService.js';
import { runStarlinkReminderJob } from '../services/starlinkKitService.js';
import {
  expireStalePendingPayments,
  reconcileRecentHubtelPayments,
  reconcileRecentPaystackPayments,
  retryPaidFulfillments,
} from '../services/paymentService.js';
import { enforceRemoteAccessRouters } from '../services/remoteAccessService.js';
import { runRouterMonitor } from '../services/routerMonitorService.js';
import { runStuckPaymentAlerts } from '../services/stuckPaymentService.js';
import { runOrgBillingJob } from '../services/orgPlatformBillingService.js';
import { reconcileProcessingWithdrawals } from '../services/payoutService.js';
import { config } from '../config.js';

let task;
let remoteAccessRouterTask;
let pppoeExpiryTask;
let hotspotPlanTask;
let expiryReminderSmsTask;
let stalePaymentsTask;
let voucherFulfillTask;
let payoutCheckTask;
let routerMonitorTask;
let hubtelReconcileTask;
let stuckPaymentTask;
let orgBillingTask;
let starlinkReminderTask;

export function startBillingScheduler() {
  if (!routerMonitorTask) {
    routerMonitorTask = cron.schedule(
      '* * * * *',
      async () => {
        try {
          const summary = await runRouterMonitor();
          if (summary.alerts > 0 || new Date().getMinutes() % 15 === 0) {
            console.log('[router.monitor] tick', new Date().toISOString(), summary);
          }
        } catch (e) {
          console.error('[router.monitor] tick failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[router.monitor] router online/offline check every minute (${config.cronTz})`);
  }

  if (!payoutCheckTask) {
    payoutCheckTask = cron.schedule(
      '*/5 * * * *',
      async () => {
        try {
          const summary = await reconcileProcessingWithdrawals();
          if (summary.checked > 0) {
            console.log('[payout] check', new Date().toISOString(), summary);
          }
        } catch (e) {
          console.error('[payout] check failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[payout] vendor payout check every 5 minutes (${config.cronTz})`);
  }

  if (!voucherFulfillTask) {
    voucherFulfillTask = cron.schedule(
      '*/2 * * * *',
      async () => {
        try {
          const summary = await retryPaidFulfillments({ maxAgeHours: 24, limit: 50 });
          if (summary.checked > 0) {
            console.log('[billing] paid fulfilment retry', new Date().toISOString(), summary);
          }
        } catch (e) {
          console.error('[billing] paid fulfilment retry failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] paid fulfilment retry every 2 minutes (${config.cronTz})`);
  }

  if (!task) {
    task = cron.schedule(
      '0 0 * * *',
      async () => {
        try {
          const summary = await runMidnightBillingJob();
          console.log('[billing]', new Date().toISOString(), JSON.stringify(summary));
        } catch (e) {
          console.error('[billing] job failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] cron scheduled 0 0 * * * (${config.cronTz})`);
  }

  if (!pppoeExpiryTask) {
    const expr = config.pppoeExpiryCron || '*/10 * * * *';
    pppoeExpiryTask = cron.schedule(
      expr,
      async () => {
        try {
          const summary = await enforceExpiredPppoeAccounts();
          const quiet =
            String(process.env.PPPOE_EXPIRY_LOG_QUIET || '').toLowerCase() === 'true' ||
            process.env.PPPOE_EXPIRY_LOG_QUIET === '1';
          if (!quiet || summary.checked > 0 || summary.syncFailed > 0) {
            console.log('[billing] pppoe expiry tick', new Date().toISOString(), summary);
          }
        } catch (e) {
          console.error('[billing] pppoe expiry tick failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] PPPoE expiry check "${expr}" (${config.cronTz})`);
  }

  if (!hotspotPlanTask) {
    hotspotPlanTask = cron.schedule(
      '*/2 * * * *',
      async () => {
        try {
          const summary = await enforceHotspotPlans();
          const kicked = summary.usage?.kicked || 0;
          const exhausted = summary.usage?.exhausted || 0;
          const removed = summary.purge?.removed || 0;
          if (kicked > 0 || exhausted > 0 || removed > 0) {
            console.log('[billing] hotspot plan tick', new Date().toISOString(), summary);
          }
        } catch (e) {
          console.error('[billing] hotspot plan tick failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] hotspot plan check every 2 minutes (${config.cronTz})`);
  }

  if (!remoteAccessRouterTask) {
    remoteAccessRouterTask = cron.schedule(
      '*/5 * * * *',
      async () => {
        try {
          const summary = await enforceRemoteAccessRouters();
          if (summary.blocked > 0 || summary.unblocked > 0 || summary.failed > 0) {
            console.log('[billing] remote access router tick', new Date().toISOString(), summary);
          }
        } catch (e) {
          console.error('[billing] remote access router tick failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] remote access router check every 5 minutes (${config.cronTz})`);
  }

  if (config.expiryReminderSms.enabled && !expiryReminderSmsTask) {
    const expr = config.expiryReminderSms.cron || '0 9 * * *';
    expiryReminderSmsTask = cron.schedule(
      expr,
      async () => {
        try {
          const summary = await runExpiryReminderSmsJob({ respectEnabledFlag: true });
          if (summary.skipped) return;
          const quiet = config.expiryReminderSms.logQuiet;
          const totalSent = (summary.pppoe?.sent || 0) + (summary.remote?.sent || 0);
          const totalFail = (summary.pppoe?.failed || 0) + (summary.remote?.failed || 0);
          if (!quiet || totalSent > 0 || totalFail > 0) {
            console.log('[billing] expiry reminder SMS', new Date().toISOString(), summary);
          }
        } catch (e) {
          console.error('[billing] expiry reminder SMS tick failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(
      `[billing] Expiry reminder SMS cron "${expr}" (${config.cronTz}) — tiers ${config.expiryReminderSms.daysThresholds.join('/')}d (on by default)`
    );
  }

  if (!hubtelReconcileTask) {
    hubtelReconcileTask = cron.schedule(
      '* * * * *',
      async () => {
        try {
          await reconcileRecentHubtelPayments({ limit: 25 });
        } catch (e) {
          console.error('[hubtel.reconcile] background tick failed', e?.message || e);
        }
        try {
          await reconcileRecentPaystackPayments({ limit: 25 });
        } catch (e) {
          console.error('[paystack.reconcile] background tick failed', e?.message || e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] Hubtel + Paystack unconfirmed-payment check every minute (${config.cronTz})`);
  }

  if (!stuckPaymentTask) {
    stuckPaymentTask = cron.schedule(
      '*/5 * * * *',
      async () => {
        try {
          const summary = await runStuckPaymentAlerts();
          if (summary.stuck > 0) console.warn('[payments.stuck] tick', new Date().toISOString(), summary);
        } catch (e) {
          console.error('[payments.stuck] tick failed', e?.message || e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] stuck payment alerts every 5 minutes (${config.cronTz})`);
  }

  if (!orgBillingTask) {
    orgBillingTask = cron.schedule(
      '*/30 * * * *',
      async () => {
        try {
          const summary = await runOrgBillingJob();
          if (summary.changed > 0 || summary.notices > 0) console.log('[org-billing] tick', new Date().toISOString(), summary);
        } catch (e) {
          console.error('[org-billing] tick failed', e?.message || e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] organisation platform billing every 30 minutes (${config.cronTz})`);
  }

  if (!starlinkReminderTask && config.expiryReminderSms.enabled) {
    const expr = config.expiryReminderSms.cron || '0 9 * * *';
    starlinkReminderTask = cron.schedule(
      expr,
      async () => {
        try {
          const summary = await runStarlinkReminderJob();
          if (summary.checked > 0 || summary.adminDigests > 0) {
            console.log('[starlink] reminders', new Date().toISOString(), summary);
          }
        } catch (e) {
          console.error('[starlink] reminders failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[starlink] renewal reminders "${expr}" (${config.cronTz})`);
  }

  if (!stalePaymentsTask) {
    stalePaymentsTask = cron.schedule(
      '15 * * * *',
      async () => {
        try {
          const summary = await expireStalePendingPayments({ maxAgeHours: 24, limit: 200 });
          if (summary.expired > 0) {
            console.log('[billing] stale pending payments', summary);
          }
        } catch (e) {
          console.error('[billing] stale pending payments failed', e);
        }
      },
      { timezone: config.cronTz }
    );
    console.log(`[billing] Stale pending payments hourly (@ :15) (${config.cronTz})`);
  }
}

export function stopBillingScheduler() {
  if (task) {
    task.stop();
    task = null;
  }
  if (pppoeExpiryTask) {
    pppoeExpiryTask.stop();
    pppoeExpiryTask = null;
  }
  if (hotspotPlanTask) {
    hotspotPlanTask.stop();
    hotspotPlanTask = null;
  }
  if (remoteAccessRouterTask) {
    remoteAccessRouterTask.stop();
    remoteAccessRouterTask = null;
  }
  if (expiryReminderSmsTask) {
    expiryReminderSmsTask.stop();
    expiryReminderSmsTask = null;
  }
  if (starlinkReminderTask) {
    starlinkReminderTask.stop();
    starlinkReminderTask = null;
  }
  if (stalePaymentsTask) {
    stalePaymentsTask.stop();
    stalePaymentsTask = null;
  }
  if (payoutCheckTask) {
    payoutCheckTask.stop();
    payoutCheckTask = null;
  }
  if (voucherFulfillTask) {
    voucherFulfillTask.stop();
    voucherFulfillTask = null;
  }
  if (hubtelReconcileTask) {
    hubtelReconcileTask.stop();
    hubtelReconcileTask = null;
  }
  if (routerMonitorTask) {
    routerMonitorTask.stop();
    routerMonitorTask = null;
  }
  if (stuckPaymentTask) {
    stuckPaymentTask.stop();
    stuckPaymentTask = null;
  }
  if (orgBillingTask) {
    orgBillingTask.stop();
    orgBillingTask = null;
  }
}
