import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { adminPool, closePools, isDatabaseBusy, runAsJob } from './db.js';
import { authenticate, authenticateBackground, requireTenant } from './auth.js';
import { HttpError } from './http.js';
import authRoutes from './routes/auth.js';
import settingsRoutes from './routes/settings.js';
import productRoutes from './routes/products.js';
import salesRoutes from './routes/sales.js';
import shiftRoutes from './routes/shifts.js';
import reportRoutes from './routes/reports.js';
import inventoryRoutes from './routes/inventory.js';
import stockCountRoutes from './routes/stockCounts.js';
import stockTransferRoutes from './routes/stockTransfers.js';
import purchasingRoutes from './routes/purchasing.js';
import customerRoutes from './routes/customers.js';
import priceListRoutes from './routes/priceLists.js';
import modifierRoutes from './routes/modifiers.js';
import tableRoutes from './routes/tables.js';
import registerRoutes, { checkSilentRegisters, checkStuckQueues, heartbeat } from './routes/registers.js';
import momoRoutes, { momoWebhook } from './routes/momo.js';
import { reconcilePending } from './momo.js';
import { capturePending } from './acquirer.js';
import platformRoutes from './routes/platform.js';
import apiKeyRoutes, { apiKeyAuth, rateLimit } from './routes/apiKeys.js';
import webhookRoutes from './routes/webhooks.js';
import { deliverDue } from './webhooks.js';
import { renewSubscriptions, runDunning, sendTrialReminders } from './billing.js';
import { recordMetrics } from './metrics.js';
import dataRequestRoutes, { dataRequestHousekeeping } from './routes/dataRequests.js';
import accountRoutes, { purgeClosedAccounts } from './routes/account.js';
import reportScheduleRoutes, { unsubscribe } from './routes/reportSchedules.js';
import { runScheduledReports } from './scheduledReports.js';
import campaignRoutes, { campaignUnsubscribe } from './routes/campaigns.js';
import { deliverCampaigns } from './campaigns.js';
import accountingRoutes from './routes/accounting.js';
import { autoPost } from './accounting.js';
import ecommerceRoutes, { orderWebhook } from './routes/ecommerce.js';
import { syncAllShops } from './ecommerce.js';
import domainRoutes, { branding } from './routes/domains.js';
import { runDomainJobs } from './domains.js';
import helpRoutes from './routes/help.js';
import headOfficeRoutes from './routes/headOffice.js';
import storeCatalogRoutes from './routes/storeCatalog.js';
import { listRegions, defaultRegion, runBackups } from './regions.js';
import { SUPPORTED_HARDWARE, HELPER_VERSION, HELPER_PORT } from '../public/shared/hardware.js';
import { lifecycle, readiness, trackInFlight, drain } from './lifecycle.js';
import { requestMetrics, captureError, flushMetrics, pruneObservability } from './observability.js';
import { installLogRedaction, refuseCardNumbers } from './pci.js';
import { idempotency, pruneIdempotencyKeys } from './idempotency.js';
import { tenantRateLimit, tenantCache } from './tenantLimits.js';
import cardPaymentRoutes, { cardWebhook } from './routes/cardPayments.js';
import { gateway as cardGateway, refundOrphans } from './cardGateway.js';
import ssoRoutes, { publicRouter as ssoPublicRoutes } from './routes/sso.js';
import { openapi } from './openapi.js';
import { requireFeature } from './flags.js';
import { tx } from './http.js';
import { serviceWorker } from './offlineShell.js';
import { every, stopJobs } from './jobs.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp() {
  installLogRedaction();
  const app = express();
  // US-1303: request ids, and timing and counting per business.
  app.use(requestMetrics);
  // US-905: in-flight requests are counted so a shutdown can wait for them.
  app.use(trackInFlight);
  app.use((req, res, next) => { if (lifecycle.draining) res.set('Connection', 'close'); next(); });
  app.disable('x-powered-by');
  // US-1202: TLS in transit. Behind the TLS-terminating proxy (TRUST_PROXY=1)
  // req.secure reflects the client's connection; plain HTTP is redirected and
  // browsers are told to use HTTPS for a year (HSTS). Health checks from the
  // load balancer on the private network stay on HTTP.
  if (config.trustProxy) app.set('trust proxy', 1);
  const forceHttps = config.forceHttps;
  app.use((req, res, next) => {
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    else if (forceHttps && req.path !== '/api/health' && req.path !== '/api/ready') {
      return res.redirect(308, `${config.appUrl}${req.originalUrl}`);
    }
    next();
  });
  // rawBody lets webhooks check the sender's signature over the exact bytes sent.
  app.use(express.json({ limit: '5mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
  // US-1204: card numbers never get in.
  app.use('/api', refuseCardNumbers);
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'same-origin');
    res.set('Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' http://127.0.0.1:9101");
    next();
  });

  // US-905: liveness (the process and database answer) and readiness (this
  // instance should get traffic: migrations applied, not shutting down).
  app.get('/api/health', async (_req, res) => {
    await adminPool.query('SELECT 1');
    res.json({ status: 'ok', time: new Date().toISOString(), version: lifecycle.version, draining: lifecycle.draining });
  });
  app.get('/api/ready', async (_req, res) => {
    const r = await readiness();
    res.status(r.ready ? 200 : 503).json(r);
  });

  app.post('/api/webhooks/momo', momoWebhook);
  // US-805: the unsubscribe link in report emails works without signing in.
  app.get('/api/report-unsubscribe/:token', unsubscribe);
  app.post('/api/report-unsubscribe/:token', unsubscribe);
  // US-705: the opt-out link in campaign messages.
  app.get('/api/campaign-unsubscribe/:token', campaignUnsubscribe);
  app.post('/api/campaign-unsubscribe/:token', campaignUnsubscribe);
  // US-1004: online store order webhook (verified by signature).
  app.post('/api/ecommerce-webhooks/:domain/orders', orderWebhook);
  app.post('/api/card-webhooks/stripe', cardWebhook);
  // US-107: branding for the sign-in page on a custom domain.
  app.get('/api/public/branding', branding);
  // US-1404: the data regions a new business can choose from.
  // US-1005: supported hardware, and the local hardware helper to download.
  app.get('/api/public/hardware', (_req, res) => res.json({ supported: SUPPORTED_HARDWARE, helper: { version: HELPER_VERSION, port: HELPER_PORT, download: '/api/public/hardware/tillcloud-helper.mjs' } }));
  // The download carries the supported list and this deployment's address, so it works as is.
  app.get('/api/public/hardware/tillcloud-helper.mjs', async (_req, res) => {
    const src = (await fs.promises.readFile(path.join(publicDir, '..', 'helper', 'tillcloud-helper.mjs'), 'utf8'))
      .replace(/\/\*SUPPORTED_HARDWARE\*\/\[\]/, () => JSON.stringify(SUPPORTED_HARDWARE))
      .replace(/\/\*APP_ORIGIN\*\/'[^']*'/, () => JSON.stringify(new URL(config.appUrl).origin));
    res.set('Content-Disposition', 'attachment; filename="tillcloud-helper.mjs"');
    res.type('text/javascript').send(src);
  });
  app.get('/api/public/regions', async (_req, res) => res.json({ regions: await listRegions(), default: defaultRegion() }));
  // US-904: background heartbeat; accepted on a locked screen and not counted as activity.
  app.post('/api/registers/:id/heartbeat', authenticateBackground, requireTenant, heartbeat);
  // US-1001: the public REST API, by API key only, with each key's permissions
  // and rate limit. It reuses the app's own handlers and permission checks.
  app.get('/api/v1/openapi.json', (_req, res) => res.json(openapi()));
  const v1 = express.Router();
  v1.use(apiKeyAuth, rateLimit, tenantRateLimit, requireFeature('public_api'), idempotency);
  v1.get('/stores', async (req, res) => res.json(await tx(req, async (c) => {
    const stores = (await c.query('SELECT id, name, address FROM stores WHERE active ORDER BY created_at')).rows;
    const regs = (await c.query('SELECT id, store_id, name FROM registers WHERE active ORDER BY created_at')).rows;
    return stores.map((st) => ({ ...st, registers: regs.filter((r) => r.store_id === st.id).map(({ id, name }) => ({ id, name })) }));
  })));
  v1.use('/products', productRoutes);
  v1.use('/inventory', inventoryRoutes);
  v1.use('/customers', customerRoutes);
  v1.use('/sales', salesRoutes);
  v1.use('/reports', reportRoutes);
  v1.use((_req, _res, next) => next(new HttpError(404, 'Not found: see /api/v1/openapi.json')));
  app.use('/api/v1', v1);

  app.use('/api/auth', authRoutes);
  app.use('/api/sso', ssoPublicRoutes, ssoRoutes);
  app.use('/api/platform', authenticate, idempotency, platformRoutes);
  // US-1305: help is for everyone signed in, platform admins included.
  app.use('/api/help', authenticate, helpRoutes);
  // TE-03: every authenticated write honours Idempotency-Key.
  // TE-04: each business's share of requests, by plan (noisy neighbours).
  app.use('/api', authenticate, requireTenant, tenantRateLimit, idempotency);
  app.use('/api', settingsRoutes);
  // TE-04: the till's product list is cached per business.
  app.use('/api/products', tenantCache, productRoutes);
  app.use('/api/sales', salesRoutes);
  app.use('/api/shifts', shiftRoutes);
  app.use('/api/reports', reportRoutes);
  app.use('/api/inventory', inventoryRoutes);
  app.use('/api/stock-counts', stockCountRoutes);
  app.use('/api/stock-transfers', stockTransferRoutes);
  app.use('/api/campaigns', campaignRoutes);
  app.use('/api/accounting', accountingRoutes);
  app.use('/api/ecommerce', ecommerceRoutes);
  app.use('/api/head-office', headOfficeRoutes);
  app.use('/api/store-catalog', storeCatalogRoutes);
  app.use('/api/card-payments', cardPaymentRoutes);
  app.use('/api/domains', requireFeature('custom_domains'), domainRoutes);
  app.use('/api/purchasing', purchasingRoutes);
  app.use('/api/customers', customerRoutes);
  app.use('/api/price-lists', priceListRoutes);
  app.use('/api/modifiers', tenantCache, modifierRoutes);
  app.use('/api/tables', requireFeature('table_service'), tableRoutes);
  app.use('/api/momo', requireFeature('mobile_money_requests'), momoRoutes);
  app.use('/api/registers', registerRoutes);
  app.use('/api/api-keys', requireFeature('public_api'), apiKeyRoutes);
  app.use('/api/webhook-endpoints', requireFeature('webhooks'), webhookRoutes);
  app.use('/api/data-requests', dataRequestRoutes);
  app.use('/api/account', accountRoutes);
  app.use('/api/report-schedules', requireFeature('scheduled_reports'), reportScheduleRoutes);
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  // TE-06: the offline app shell (the worker's file list is built from public/).
  app.get('/sw.js', serviceWorker(publicDir));
  app.use(express.static(publicDir, { index: 'index.html', maxAge: 0 }));
  app.get('/{*path}', (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed') err = new HttpError(400, 'Request body is not valid JSON');
    // US-1401: row-level security refused a write (another store's rows).
    if (err.code === '42501' && /row-level security/.test(err.message)) err = new HttpError(403, 'You do not have access to that store');
    // F2: the database is busy (no free connection, a statement or transaction
    // ran too long). Retryable: tills queue the sale, the API client backs off.
    if (!err.status && isDatabaseBusy(err)) {
      res.set('Retry-After', '2');
      captureError(err, req, 503);
      console.error(`[error] ${req.method} ${req.path} tenant=${req.auth?.tenantId || '-'} request=${req.id} database busy: ${err.message}`);
      return res.status(503).json({ error: 'The service is busy right now. Please try again in a moment.', retry_after: 2 });
    }
    const status = err.status || 500;
    if (status >= 500) {
      // US-1303: tagged with the business and request, stored for the platform console.
      console.error(`[error] ${req.method} ${req.path} tenant=${req.auth?.tenantId || '-'} request=${req.id}`, err);
      captureError(err, req, status);
    }
    res.status(status).json({ error: status >= 500 ? 'Something went wrong on our side' : err.message, ...(err.details || {}) });
  });
  return app;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const app = createApp();
  const server = app.listen(config.port, () => console.log(`[server] TillCloud POS ${lifecycle.version} listening on :${config.port}`));
  // US-905: a release stops this instance with SIGTERM: finish what is in flight, then exit.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      console.log(`[server] ${signal}: shutting down gracefully`);
      stopJobs();
      drain(server, { beforeExit: async () => { await flushMetrics().catch(() => {}); await closePools().catch(() => {}); } })
        .then(() => process.exit(0), (err) => { console.error('[server] shutdown failed', err); process.exit(1); });
    });
  }
  // Background jobs (src/jobs.js): each runs on the job pool, apart from requests (F2),
  // never overlaps itself, and by default runs on one instance at a time (F4).
  // singleton: false marks jobs that share work out row by row (per-instance
  // metrics, or rows claimed with SKIP LOCKED or a lease), so every instance helps.
  // US-503: catch lost mobile money webhooks and expire unanswered requests.
  every('momo reconciliation', 30_000, reconcilePending);
  // US-502: the simulated card gateway sends its webhooks here; abandoned card charges are refunded.
  cardGateway.webhookUrl ||= `http://127.0.0.1:${config.port}/api/card-webhooks/stripe`;
  every('card orphan refunds', 300_000, refundOrphans);
  // TE-03: idempotency keys are kept for 24 hours.
  every('idempotency prune', 3_600_000, pruneIdempotencyKeys);
  // US-1303: request metrics are written every minute; old ones are pruned daily.
  every('metrics flush', 60_000, flushMetrics, { singleton: false });
  every('metrics prune', 86_400_000, pruneObservability);
  // US-1404: daily backups of each business, to storage in its own region.
  every('backups', 3_600_000, runBackups);
  // US-904: alert managers about registers in use that stopped reporting in.
  every('silent registers', 60_000, checkSilentRegisters);
  // F12: tills online with offline sales stuck for over an hour.
  every('stuck till queues', 300_000, checkStuckQueues);
  // US-903: capture offline card payments once the gateway can be reached.
  every('card capture', 30_000, capturePending, { singleton: false });
  // US-107: custom domain checks and certificates.
  every('domains', 600_000, runDomainJobs);
  // US-1004: online store sync.
  every('ecommerce sync', 300_000, syncAllShops);
  // US-1003: accounting journals posted automatically.
  every('accounting auto-post', 3_600_000, autoPost);
  // US-705: campaign messages.
  every('campaign delivery', 15_000, deliverCampaigns, { singleton: false });
  // US-805: scheduled report emails.
  every('scheduled reports', 300_000, runScheduledReports);
  // US-1002: send queued webhook events.
  every('webhook delivery', 5_000, deliverDue, { singleton: false });
  // US-1104/1105/1106: renew subscriptions, end cancelled ones, retry failed
  // charges, then bring the daily SaaS metrics up to date.
  every('billing', 3_600_000, async () => { await renewSubscriptions(); await runDunning(); await sendTrialReminders(); await recordMetrics(); }, { runNow: true });
  // US-1205: remind admins of personal data requests nearing their deadline.
  every('privacy housekeeping', 3_600_000, dataRequestHousekeeping, { runNow: true });
  // US-106: delete businesses whose 30-day recovery window after closing has passed.
  every('closed account purge', 3_600_000, purgeClosedAccounts, { runNow: true });
}
