// US-1004: two-way product and stock sync with an online store.
//
// Rules:
//  - Catalogue (name and price): a change on one side since the last sync is
//    copied to the other. If both sides changed the same product, the POS wins
//    and the conflict is logged.
//  - Products created online are imported into the POS; POS products are
//    listed online.
//  - Stock: the POS always wins. Online orders arrive by signed webhook and
//    come off POS stock (once per order); then the POS quantity is pushed, and
//    any different quantity online is overwritten and logged.
//
// The shop is simulated in memory with the shape of the Shopify Admin API.
import crypto from 'node:crypto';
import { adminPool, withAdmin, withTenant } from './db.js';
import { moveStock, byProductId } from './inventory.js';

// ---------------------------------------------------------------- simulated shop

const shops = new Map();
const shopOf = (domain) => {
  if (!shops.has(domain)) shops.set(domain, { products: new Map(), seq: 1000, orders: 1000 });
  return shops.get(domain);
};

export const shop = {
  list: (domain) => [...shopOf(domain).products.values()].map((p) => ({ ...p })),
  get: (domain, id) => { const p = shopOf(domain).products.get(id); return p ? { ...p } : null; },
  create(domain, { sku, title, price_cents, inventory }) {
    const s = shopOf(domain);
    const id = `gid://shopify/Product/${++s.seq}`;
    s.products.set(id, { id, sku, title, price_cents, inventory, updated_at: new Date().toISOString() });
    return id;
  },
  update(domain, id, fields) {
    const p = shopOf(domain).products.get(id);
    if (!p) throw new Error(`Shop product ${id} not found`);
    Object.assign(p, fields, { updated_at: new Date().toISOString() });
  },
  remove: (domain, id) => shopOf(domain).products.delete(id),
  /** An order placed online: inventory drops in the shop, and a webhook payload is produced. */
  order(domain, lines) {
    const s = shopOf(domain);
    const items = lines.map((l) => {
      const p = [...s.products.values()].find((x) => x.sku === l.sku);
      if (p) p.inventory -= l.qty;
      return { product_id: p?.id || null, sku: l.sku, title: p?.title || l.title || l.sku, quantity: l.qty, price_cents: p?.price_cents ?? l.price_cents ?? 0 };
    });
    const n = ++s.orders;
    return { id: `gid://shopify/Order/${n}`, name: `#${n}`, line_items: items,
      total_cents: items.reduce((t, i) => t + i.quantity * i.price_cents, 0), created_at: new Date().toISOString() };
  },
  reset: () => shops.clear(),
};

export const signWebhook = (secret, raw) => crypto.createHmac('sha256', secret).update(raw).digest('base64');

// ---------------------------------------------------------------- sync

const title = (p) => (p.variant_name ? `${p.name} - ${p.variant_name}` : p.name);

/** Runs a full two-way sync for one business. Returns counts. */
export async function syncShop(tenantId) {
  return withTenant(tenantId, async (c) => {
    const conn = (await c.query('SELECT * FROM ecommerce_connections FOR UPDATE')).rows[0];
    if (!conn) return null;
    const domain = conn.shop_domain;
    const counts = { pushed: 0, pulled: 0, listed: 0, imported: 0, stock_overwritten: 0, conflicts: 0 };
    const log = (kind, productId, message) => c.query(
      'INSERT INTO ecommerce_sync_log (tenant_id, kind, product_id, message) VALUES (current_tenant_id(), $1, $2, $3)', [kind, productId, message]);

    const pos = (await c.query(
      `SELECT p.*, coalesce(sl.qty, 0) AS qty FROM products p
         LEFT JOIN stock_levels sl ON sl.product_id = p.id AND sl.store_id = $1
        WHERE p.track_stock AND NOT EXISTS (SELECT 1 FROM products v WHERE v.parent_id = p.id)`, [conn.store_id])).rows;
    const posById = new Map(pos.map((p) => [p.id, p]));
    const links = (await c.query('SELECT * FROM ecommerce_links')).rows;
    const linkedProducts = new Set(links.map((l) => l.product_id));
    const linkedExternal = new Set(links.map((l) => l.external_id));
    const online = shop.list(domain);
    const onlineById = new Map(online.map((s) => [s.id, s]));

    const saveLink = (productId, externalId, t, price, qty) => c.query(
      `INSERT INTO ecommerce_links (tenant_id, product_id, external_id, synced_title, synced_price_cents, synced_qty, synced_at)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, now())
       ON CONFLICT (tenant_id, product_id) DO UPDATE SET external_id = $2, synced_title = $3, synced_price_cents = $4, synced_qty = $5, synced_at = now()`,
      [productId, externalId, t, price, qty]);

    for (const link of links) {
      const p = posById.get(link.product_id);
      let s = onlineById.get(link.external_id);
      if (!p) continue;
      if (!p.active) {
        // No longer sold in the POS: nothing left to sell online either.
        if (s && s.inventory !== 0) { shop.update(domain, s.id, { inventory: 0 }); await log('pushed', p.id, `${title(p)} is inactive in the POS: online stock set to 0`); }
        continue;
      }
      if (!s) {
        const id = shop.create(domain, { sku: p.sku, title: title(p), price_cents: p.price_cents, inventory: p.qty });
        await log('listed', p.id, `${title(p)} was missing online and has been listed again`);
        await c.query('UPDATE ecommerce_links SET external_id = $2 WHERE id = $1', [link.id, id]);
        await saveLink(p.id, id, title(p), p.price_cents, p.qty);
        counts.listed++;
        continue;
      }
      const posChanged = title(p) !== link.synced_title || p.price_cents !== link.synced_price_cents;
      const shopChanged = s.title !== link.synced_title || s.price_cents !== link.synced_price_cents;
      let finalTitle = title(p);
      let finalPrice = p.price_cents;
      if (shopChanged && !posChanged) {
        // Edited online only: bring it into the POS (name only for products without variants).
        if (!p.variant_name && s.title !== p.name) await c.query('UPDATE products SET name = $2, updated_at = now() WHERE id = $1', [p.id, s.title]);
        if (s.price_cents !== p.price_cents) await c.query('UPDATE products SET price_cents = $2, updated_at = now() WHERE id = $1', [p.id, s.price_cents]);
        finalTitle = p.variant_name ? title(p) : s.title;
        finalPrice = s.price_cents;
        await log('pulled', p.id, `Online change copied to the POS: "${s.title}" at ${(s.price_cents / 100).toFixed(2)}`);
        counts.pulled++;
        if (finalTitle !== s.title) shop.update(domain, s.id, { title: finalTitle });
      } else if (posChanged) {
        if (shopChanged) {
          await log('conflict', p.id, `Changed in both places; the POS wins: "${title(p)}" at ${(p.price_cents / 100).toFixed(2)} replaces "${s.title}" at ${(s.price_cents / 100).toFixed(2)}`);
          counts.conflicts++;
        } else {
          await log('pushed', p.id, `POS change sent online: "${title(p)}" at ${(p.price_cents / 100).toFixed(2)}`);
        }
        shop.update(domain, s.id, { title: title(p), price_cents: p.price_cents });
        counts.pushed++;
      }
      // Stock: POS wins.
      s = shop.get(domain, s.id);
      if (s.inventory !== p.qty) {
        if (s.inventory !== link.synced_qty) {
          await log('stock_overwritten', p.id, `Online stock for ${title(p)} was ${s.inventory}; set to the POS quantity ${p.qty}`);
          counts.stock_overwritten++;
        }
        shop.update(domain, s.id, { inventory: p.qty });
      }
      await saveLink(p.id, s.id, finalTitle, finalPrice, p.qty);
    }

    // POS products not online yet: link by SKU if the shop has it, otherwise list them.
    for (const p of pos.filter((x) => x.active && !linkedProducts.has(x.id))) {
      const match = online.find((s) => s.sku === p.sku && !linkedExternal.has(s.id));
      if (match) {
        shop.update(domain, match.id, { title: title(p), price_cents: p.price_cents, inventory: p.qty });
        linkedExternal.add(match.id);
        await saveLink(p.id, match.id, title(p), p.price_cents, p.qty);
        await log('pushed', p.id, `${title(p)} matched online by SKU ${p.sku}; POS name, price and stock applied`);
        counts.pushed++;
      } else {
        const id = shop.create(domain, { sku: p.sku, title: title(p), price_cents: p.price_cents, inventory: p.qty });
        linkedExternal.add(id);
        await saveLink(p.id, id, title(p), p.price_cents, p.qty);
        counts.listed++;
      }
    }
    if (counts.listed) await log('listed', null, `${counts.listed} POS product${counts.listed === 1 ? '' : 's'} listed online`);

    // Products created online: import them, with the online quantity as opening stock.
    for (const s of online.filter((x) => !linkedExternal.has(x.id))) {
      const existing = (await c.query('SELECT id FROM products WHERE sku = $1', [s.sku])).rows[0];
      if (existing) {
        await log('error', existing.id, `Online product "${s.title}" has SKU ${s.sku}, used by a POS product that does not track stock or has variants; not linked`);
        continue;
      }
      const p = (await c.query(
        `INSERT INTO products (tenant_id, name, sku, price_cents, track_stock) VALUES (current_tenant_id(), $1, $2, $3, true) RETURNING *`,
        [s.title, s.sku || `WEB-${s.id.split('/').pop()}`, s.price_cents])).rows[0];
      if (s.inventory > 0) {
        await moveStock(c, { storeId: conn.store_id, product: p, change: s.inventory, reason: 'opening', note: `Imported from ${domain}` });
      }
      await saveLink(p.id, s.id, s.title, s.price_cents, Math.max(0, s.inventory));
      await log('imported', p.id, `"${s.title}" was created online and has been added to the POS`);
      counts.imported++;
    }

    await c.query('UPDATE ecommerce_connections SET last_sync_at = now(), last_sync_summary = $1', [counts]);
    return counts;
  });
}

/**
 * Online order webhook. Verifies the signature over the raw body, takes each
 * line off POS stock at the shop's store once (the order id is the key), then
 * syncs so the shop shows POS stock.
 */
export async function receiveOrder(domain, raw, signature) {
  const conn = (await adminPool.query('SELECT * FROM ecommerce_connections WHERE shop_domain = $1', [domain])).rows[0];
  if (!conn) return { status: 404, error: 'Unknown shop' };
  const expected = Buffer.from(signWebhook(conn.webhook_secret, raw));
  const given = Buffer.from(String(signature || ''));
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return { status: 401, error: 'Bad signature' };
  let order;
  try { order = JSON.parse(raw); } catch { return { status: 400, error: 'Not JSON' }; }
  if (!order?.id || !Array.isArray(order.line_items)) return { status: 400, error: 'Not an order' };
  const r = await withTenant(conn.tenant_id, async (c) => {
    const ins = await c.query(
      `INSERT INTO ecommerce_orders (tenant_id, external_order_id, order_number, total_cents, lines)
       VALUES (current_tenant_id(), $1, $2, $3, $4) ON CONFLICT (tenant_id, external_order_id) DO NOTHING RETURNING id`,
      [String(order.id), String(order.name || ''), Number(order.total_cents) || 0, JSON.stringify(order.line_items)]);
    if (!ins.rowCount) return { duplicate: true };
    const unmatched = [];
    const moves = [];
    for (const li of order.line_items) {
      const qty = Number(li.quantity);
      if (!Number.isInteger(qty) || qty <= 0) continue;
      const p = (await c.query(
        `SELECT p.* FROM products p LEFT JOIN ecommerce_links l ON l.product_id = p.id
          WHERE (l.external_id = $1 OR p.sku = $2) AND p.track_stock ORDER BY l.external_id = $1 DESC NULLS LAST LIMIT 1`,
        [String(li.product_id || ''), String(li.sku || '')])).rows[0];
      if (!p) { unmatched.push(li); continue; }
      // The goods are already sold online: stock may go negative, to be counted.
      moves.push({ p, qty });
    }
    // F9: stock changed in product id order, as every other stock change does.
    moves.sort((a, b) => byProductId(a.p.id, b.p.id));
    for (const { p, qty } of moves) {
      await moveStock(c, { storeId: conn.store_id, product: p, change: -qty, reason: 'online_order', note: `Online order ${order.name || order.id}`, allowNegative: true });
    }
    if (unmatched.length) await c.query('UPDATE ecommerce_orders SET unmatched = $2 WHERE id = $1', [ins.rows[0].id, JSON.stringify(unmatched)]);
    await c.query('INSERT INTO ecommerce_sync_log (tenant_id, kind, message) VALUES (current_tenant_id(), $1, $2)',
      ['order', `Online order ${order.name || order.id}: ${order.line_items.length} line${order.line_items.length === 1 ? '' : 's'} taken off stock${unmatched.length ? `, ${unmatched.length} not matched to a POS product` : ''}`]);
    return { duplicate: false, unmatched: unmatched.length };
  });
  if (!r.duplicate) await syncShop(conn.tenant_id);
  return { status: 200, ...r };
}

/** Every 5 minutes: sync every connected business (catches POS sales and edits). */
export async function syncAllShops() {
  const ids = await withAdmin(async (c) => (await c.query(
    `SELECT e.tenant_id FROM ecommerce_connections e JOIN tenants t ON t.id = e.tenant_id WHERE t.status = 'active' AND t.closed_at IS NULL`)).rows);
  for (const { tenant_id: id } of ids) {
    try { await syncShop(id); } catch (err) { console.error('[ecommerce] sync failed', id, err); }
  }
}
