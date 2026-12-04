// US-1002: managing webhook endpoints (Settings → Webhooks).
import { Router } from 'express';
import crypto from 'node:crypto';
import { requirePermission } from '../auth.js';
import { audit, badRequest, conflict, notFound, str, tx, uuid } from '../http.js';
import { encryptSecret } from '../mfa.js';
import { EVENTS, checkUrl, deliverDue } from '../webhooks.js';

const router = Router();
router.use(requirePermission('settings.manage'));

const COLUMNS = `e.id, e.url, e.description, e.events, e.active, e.created_at,
  (SELECT count(*)::int FROM webhook_deliveries d WHERE d.endpoint_id = e.id AND d.status = 'failed') AS failed_count,
  (SELECT count(*)::int FROM webhook_deliveries d WHERE d.endpoint_id = e.id AND d.status = 'pending') AS pending_count,
  (SELECT max(d.delivered_at) FROM webhook_deliveries d WHERE d.endpoint_id = e.id) AS last_delivered_at`;

function readEvents(raw) {
  const events = [...new Set(Array.isArray(raw) ? raw : [])];
  if (!events.length) throw badRequest('Choose at least one event');
  const bad = events.find((e) => !EVENTS[e]);
  if (bad) throw badRequest(`Unknown event "${bad}"`);
  return events;
}
async function readUrl(raw) {
  const text = str(raw, { field: 'URL', required: true, max: 500 });
  try { return (await checkUrl(text)).toString(); } catch (err) { throw badRequest(err.message); }
}

router.get('/', async (req, res) => {
  const endpoints = await tx(req, async (c) => (await c.query(`SELECT ${COLUMNS} FROM webhook_endpoints e ORDER BY e.created_at`)).rows);
  res.json({ endpoints, events: Object.entries(EVENTS).map(([key, label]) => ({ key, label })) });
});

router.post('/', async (req, res) => {
  const url = await readUrl(req.body?.url);
  const events = readEvents(req.body?.events);
  const description = str(req.body?.description, { field: 'Description', max: 200 });
  const secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
  const row = await tx(req, async (c) => {
    if ((await c.query('SELECT count(*)::int AS n FROM webhook_endpoints')).rows[0].n >= 10) {
      throw conflict('A business can have up to 10 webhook endpoints');
    }
    const r = (await c.query(
      `INSERT INTO webhook_endpoints (tenant_id, url, description, events, secret_enc, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5) RETURNING id`,
      [url, description, events, encryptSecret(secret), req.auth.memberId])).rows[0];
    await audit(c, req, 'webhook.created', 'webhook_endpoint', r.id, { url, events });
    return (await c.query(`SELECT ${COLUMNS} FROM webhook_endpoints e WHERE e.id = $1`, [r.id])).rows[0];
  });
  // The signing secret is shown this once; it is stored encrypted.
  res.status(201).json({ ...row, secret });
});

router.put('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  const url = await readUrl(req.body?.url);
  const events = readEvents(req.body?.events);
  const description = str(req.body?.description, { field: 'Description', max: 200 });
  const active = req.body?.active !== false;
  res.json(await tx(req, async (c) => {
    const r = (await c.query(
      'UPDATE webhook_endpoints SET url = $2, events = $3, description = $4, active = $5 WHERE id = $1 RETURNING id',
      [id, url, events, description, active])).rows[0];
    if (!r) throw notFound('Webhook not found');
    await audit(c, req, 'webhook.updated', 'webhook_endpoint', id, { url, events, active });
    return (await c.query(`SELECT ${COLUMNS} FROM webhook_endpoints e WHERE e.id = $1`, [id])).rows[0];
  }));
});

router.delete('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = (await c.query('DELETE FROM webhook_endpoints WHERE id = $1 RETURNING url', [id])).rows[0];
    if (!r) throw notFound('Webhook not found');
    await audit(c, req, 'webhook.deleted', 'webhook_endpoint', id, r);
  });
  res.status(204).end();
});

// Sends a ping event to this endpoint only, straight away.
router.post('/:id/test', async (req, res) => {
  const id = uuid(req.params.id);
  const deliveryId = await tx(req, async (c) => {
    const e = (await c.query('SELECT id, active FROM webhook_endpoints WHERE id = $1', [id])).rows[0];
    if (!e) throw notFound('Webhook not found');
    if (!e.active) throw badRequest('Turn the webhook on before testing it');
    const eventId = crypto.randomUUID();
    return (await c.query(
      `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event_type, payload)
       VALUES (current_tenant_id(), $1, $2::text::uuid, 'ping', jsonb_build_object('id', $2::text, 'type', 'ping', 'created_at', now(),
               'business_id', current_tenant_id(), 'data', jsonb_build_object('message', 'Test event from TillCloud')))
       RETURNING id`, [id, eventId])).rows[0].id;
  });
  await deliverDue({ deliveryId });
  res.json(await tx(req, async (c) => (await c.query('SELECT * FROM webhook_deliveries WHERE id = $1', [deliveryId])).rows[0]));
});

router.get('/:id/deliveries', async (req, res) => {
  const id = uuid(req.params.id);
  const status = ['pending', 'succeeded', 'failed'].includes(req.query.status) ? req.query.status : null;
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT id, event_id, event_type, payload, status, attempts, next_attempt_at, last_status_code, last_error,
            last_duration_ms, created_at, delivered_at
       FROM webhook_deliveries WHERE endpoint_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC LIMIT 100`, [id, status])).rows));
});

// Sends a failed (or waiting) delivery again now, with a fresh set of attempts.
router.post('/deliveries/:id/retry', async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = (await c.query(
      `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now()
        WHERE id = $1 AND status <> 'succeeded' RETURNING event_type`, [id])).rows[0];
    if (!r) throw notFound('No failed delivery with that id');
    await audit(c, req, 'webhook.retried', 'webhook_delivery', id, r);
  });
  await deliverDue({ deliveryId: id });
  res.json(await tx(req, async (c) => (await c.query('SELECT * FROM webhook_deliveries WHERE id = $1', [id])).rows[0]));
});

export default router;
