// US-1004: online store sync (Settings → Online store), the order webhook,
// and a simulator standing in for the shop's own admin, for demos and tests.
import { Router } from 'express';
import crypto from 'node:crypto';
import { requirePermission } from '../auth.js';
import { config } from '../config.js';
import { audit, badRequest, conflict, int, notFound, str, tx, uuid } from '../http.js';
import { receiveOrder, shop, signWebhook, syncShop } from '../ecommerce.js';

const router = Router();
router.use(requirePermission('settings.manage'));

const webhookUrl = (domain) => `${config.appUrl}/api/ecommerce-webhooks/${encodeURIComponent(domain)}/orders`;

async function connection(c) {
  return (await c.query(
    `SELECT e.platform, e.shop_domain, e.store_id, s.name AS store_name, e.connected_at, e.last_sync_at, e.last_sync_summary
       FROM ecommerce_connections e JOIN stores s ON s.id = e.store_id`)).rows[0] || null;
}

router.get('/', async (req, res) => {
  res.json(await tx(req, async (c) => {
    const conn = await connection(c);
    if (!conn) return { connection: null };
    return {
      connection: { ...conn, webhook_url: webhookUrl(conn.shop_domain) },
      linked: (await c.query('SELECT count(*)::int AS n FROM ecommerce_links')).rows[0].n,
      log: (await c.query(
        `SELECT l.kind, l.message, l.created_at, p.name AS product FROM ecommerce_sync_log l LEFT JOIN products p ON p.id = l.product_id
          ORDER BY l.id DESC LIMIT 50`)).rows,
      orders: (await c.query('SELECT order_number, total_cents, lines, unmatched, received_at FROM ecommerce_orders ORDER BY received_at DESC LIMIT 20')).rows,
    };
  }));
});

router.post('/connect', async (req, res) => {
  const domain = str(req.body?.shop_domain, { field: 'Shop address', required: true, max: 120 }).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) throw badRequest('Enter the shop address, like my-shop.myshopify.com');
  const storeId = uuid(req.body?.store_id, 'store_id');
  const secret = crypto.randomBytes(24).toString('base64url');
  await tx(req, async (c) => {
    if (!(await c.query('SELECT 1 FROM stores WHERE id = $1', [storeId])).rowCount) throw notFound('Store not found');
    if ((await c.query('SELECT 1 FROM ecommerce_connections')).rowCount) throw conflict('An online store is already connected. Disconnect it first.');
    try {
      await c.query(
        `INSERT INTO ecommerce_connections (tenant_id, platform, shop_domain, store_id, webhook_secret) VALUES (current_tenant_id(), 'shopify', $1, $2, $3)`,
        [domain, storeId, secret]);
    } catch (err) {
      if (err.code === '23505') throw conflict('That shop is connected to another business');
      throw err;
    }
    await audit(c, req, 'ecommerce.connected', 'ecommerce', '', { shop_domain: domain });
  });
  const counts = await syncShop(req.auth.tenantId);
  // The secret is shown once, to paste into the shop's webhook settings.
  res.status(201).json({ shop_domain: domain, webhook_url: webhookUrl(domain), webhook_secret: secret, first_sync: counts });
});

router.post('/sync', async (req, res) => {
  const counts = await syncShop(req.auth.tenantId);
  if (!counts) throw badRequest('Connect an online store first');
  res.json(counts);
});

router.post('/disconnect', async (req, res) => {
  await tx(req, async (c) => {
    await c.query('DELETE FROM ecommerce_links');
    await c.query('DELETE FROM ecommerce_connections');
    await audit(c, req, 'ecommerce.disconnected', 'ecommerce', '', {});
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- simulator (the shop's side)

async function domainOf(req) {
  const conn = await tx(req, (c) => connection(c));
  if (!conn) throw badRequest('Connect an online store first');
  return conn.shop_domain;
}

router.get('/simulator', async (req, res) => {
  res.json(shop.list(await domainOf(req)).sort((a, b) => a.title.localeCompare(b.title)));
});

// An edit made in the shop's own admin.
router.put('/simulator/products', async (req, res) => {
  const domain = await domainOf(req);
  const b = req.body || {};
  const fields = {};
  if (b.title != null) fields.title = str(b.title, { field: 'Title', required: true, max: 120 });
  if (b.price_cents != null) fields.price_cents = int(b.price_cents, { field: 'Price', min: 0 });
  if (b.inventory != null) fields.inventory = int(b.inventory, { field: 'Inventory', min: -100000, max: 1000000 });
  if (b.id) {
    if (!shop.get(domain, b.id)) throw notFound('Online product not found');
    shop.update(domain, b.id, fields);
    return res.json(shop.get(domain, b.id));
  }
  const id = shop.create(domain, { sku: str(b.sku, { field: 'SKU', required: true, max: 60 }), title: fields.title || 'New product',
    price_cents: fields.price_cents ?? 0, inventory: fields.inventory ?? 0 });
  res.status(201).json(shop.get(domain, id));
});

// A customer orders online: the shop sends its signed webhook to us.
router.post('/simulator/orders', async (req, res) => {
  const domain = await domainOf(req);
  const lines = (Array.isArray(req.body?.lines) ? req.body.lines : []).map((l) => ({
    sku: str(l.sku, { field: 'SKU', required: true, max: 60 }), qty: int(l.qty, { field: 'Quantity', min: 1, max: 1000 }) }));
  if (!lines.length) throw badRequest('Add at least one line');
  const order = shop.order(domain, lines);
  const raw = JSON.stringify(order);
  const secret = await tx(req, async (c) => (await c.query('SELECT webhook_secret FROM ecommerce_connections')).rows[0].webhook_secret);
  const r = await receiveOrder(domain, raw, signWebhook(secret, raw));
  res.status(r.status).json({ order, ...r });
});

export default router;

/** Public webhook: POST /api/ecommerce-webhooks/:domain/orders, signed with X-Shopify-Hmac-Sha256. */
export async function orderWebhook(req, res) {
  const r = await receiveOrder(String(req.params.domain || '').toLowerCase(), req.rawBody?.toString('utf8') || '', req.get('X-Shopify-Hmac-Sha256'));
  res.status(r.status).json(r.error ? { error: r.error } : { received: true, duplicate: r.duplicate });
}
