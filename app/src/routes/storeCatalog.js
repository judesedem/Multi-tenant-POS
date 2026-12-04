// US-1402: franchise catalog. Head office owns one catalog (names, prices,
// tax, menu). Each store may override the price and take items off its menu,
// within the rules head office sets: whether stores may override at all, and
// how far a local price may move from the central price. Every change is kept
// in an append-only history. Staff limited to some stores (US-1401) see and
// change only their stores' overrides; the database enforces it.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { HttpError, audit, badRequest, notFound, str, tx, uuid } from '../http.js';

const router = Router();
const manage = requirePermission('products.manage');
export const MODES = ['off', 'price', 'price_and_menu'];

const diffPct = (price, central) => (price == null || !central ? null : Math.round((1000 * (price - central)) / central) / 10);
/** Whether a local price is within the allowed distance from the central price. */
export const withinLimit = (price, central, maxPct) => maxPct == null || price == null
  || Math.abs(price - central) <= Math.floor((central * maxPct) / 100);

async function rules(c) {
  const t = (await c.query('SELECT store_overrides AS mode, override_max_pct AS max_pct FROM tenants')).rows[0];
  return { mode: t.mode, max_pct: t.max_pct };
}

async function storeOr404(c, id) {
  const s = (await c.query('SELECT id, name FROM stores WHERE id = $1', [id])).rows[0];
  if (!s) throw notFound('Store not found');
  // Stores are visible to everyone in the business; overrides are not.
  return s;
}
const checkStoreAccess = (req, storeId) => {
  if (req.auth.storeIds && !req.auth.storeIds.includes(storeId)) throw new HttpError(403, 'You do not have access to that store');
};

router.get('/rules', async (req, res) => {
  res.json(await tx(req, rules));
});

// Head office only: someone limited to some stores cannot loosen the rules.
router.put('/rules', requirePermission('settings.manage'), async (req, res) => {
  if (req.auth.storeIds) throw new HttpError(403, 'Only head office can change the catalog rules');
  const mode = req.body?.mode;
  if (!MODES.includes(mode)) throw badRequest(`mode must be one of ${MODES.join(', ')}`);
  let maxPct = req.body?.max_pct;
  if (maxPct === '' || maxPct === undefined) maxPct = null;
  if (maxPct !== null) {
    maxPct = Number(maxPct);
    if (!Number.isInteger(maxPct) || maxPct < 0 || maxPct > 500) throw badRequest('Maximum difference must be a whole percentage from 0 to 500');
  }
  res.json(await tx(req, async (c) => {
    const before = await rules(c);
    await c.query('UPDATE tenants SET store_overrides = $1, override_max_pct = $2', [mode, maxPct]);
    await audit(c, req, 'catalog.rules_changed', 'tenant', req.auth.tenantId, { from: before, to: { mode, max_pct: maxPct } });
    return { mode, max_pct: maxPct };
  }));
});

// Every product with its central price and this store's override, if any.
router.get('/', async (req, res) => {
  const storeId = uuid(req.query.store_id, 'store_id');
  checkStoreAccess(req, storeId);
  res.json(await tx(req, async (c) => {
    const store = await storeOr404(c, storeId);
    const r = await rules(c);
    const rows = (await c.query(
      `SELECT p.id, p.name, p.variant_name, p.sku, p.price_cents AS central_price_cents, cat.name AS category_name,
              o.price_cents AS store_price_cents, coalesce(o.available, true) AS available, o.reason, o.updated_at,
              u.full_name AS updated_by_name
         FROM products p
         LEFT JOIN categories cat ON cat.id = p.category_id
         LEFT JOIN store_product_overrides o ON o.product_id = p.id AND o.store_id = $1
         LEFT JOIN memberships m ON m.id = o.updated_by
         LEFT JOIN users u ON u.id = m.user_id
        WHERE p.active
        ORDER BY (o.id IS NULL), cat.sort_order NULLS LAST, p.name, p.variant_name`, [storeId])).rows.map((x) => ({
      ...x,
      overridden: x.store_price_cents != null || !x.available,
      price_cents: x.store_price_cents ?? x.central_price_cents,
      diff_pct: diffPct(x.store_price_cents, x.central_price_cents),
      // The central price may have moved since the override was set.
      out_of_range: !withinLimit(x.store_price_cents, x.central_price_cents, r.max_pct),
    }));
    return { store, rules: r, can_edit: r.mode !== 'off', rows,
      summary: { overridden: rows.filter((x) => x.overridden).length, price: rows.filter((x) => x.store_price_cents != null).length,
        hidden: rows.filter((x) => !x.available).length, out_of_range: rows.filter((x) => x.out_of_range).length } };
  }));
});

// Head office's view: every override in every store the person may see.
router.get('/overview', async (req, res) => {
  res.json(await tx(req, async (c) => {
    const r = await rules(c);
    const rows = (await c.query(
      `SELECT o.store_id, s.name AS store_name, p.id AS product_id, p.name, p.variant_name, p.sku, p.price_cents AS central_price_cents,
              o.price_cents AS store_price_cents, o.available, o.reason, o.updated_at, u.full_name AS updated_by_name
         FROM store_product_overrides o
         JOIN stores s ON s.id = o.store_id JOIN products p ON p.id = o.product_id
         LEFT JOIN memberships m ON m.id = o.updated_by LEFT JOIN users u ON u.id = m.user_id
        ORDER BY s.name, p.name, p.variant_name`)).rows
      .map((x) => ({ ...x, diff_pct: diffPct(x.store_price_cents, x.central_price_cents),
        out_of_range: !withinLimit(x.store_price_cents, x.central_price_cents, r.max_pct) }));
    return { rules: r, rows };
  }));
});

// History, newest first; for one store and/or one product.
router.get('/history', async (req, res) => {
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  const productId = req.query.product_id ? uuid(req.query.product_id, 'product_id') : null;
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT e.*, s.name AS store_name, p.name AS product_name, p.variant_name
       FROM store_override_events e JOIN stores s ON s.id = e.store_id JOIN products p ON p.id = e.product_id
      WHERE ($1::uuid IS NULL OR e.store_id = $1) AND ($2::uuid IS NULL OR e.product_id = $2)
      ORDER BY e.created_at DESC LIMIT 200`, [storeId, productId])).rows));
});

async function record(c, req, { storeId, product, action, before, after, reason }) {
  await c.query(
    `INSERT INTO store_override_events (tenant_id, store_id, product_id, action, old_price_cents, new_price_cents,
                                        old_available, new_available, central_price_cents, reason, actor_id, actor_name)
     VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [storeId, product.id, action, before?.price_cents ?? null, after?.price_cents ?? null,
      before ? before.available : null, after ? after.available : null, product.price_cents, reason,
      req.auth.memberId || null, req.auth.name || '']);
  await audit(c, req, `catalog.override_${action}`, 'product', product.id,
    { store_id: storeId, sku: product.sku, central_price_cents: Number(product.price_cents),
      from: before ? { price_cents: before.price_cents, available: before.available } : null,
      to: after ? { price_cents: after.price_cents, available: after.available } : null, reason });
}

// Set (or clear) one product's override in one store.
// Body: { price_cents: number|null, available: boolean, reason }. A price of
// null and available true clears the override.
router.put('/:storeId/:productId', manage, async (req, res) => {
  const storeId = uuid(req.params.storeId, 'store_id');
  const productId = uuid(req.params.productId, 'product_id');
  checkStoreAccess(req, storeId);
  const reason = str(req.body?.reason, { field: 'Reason', max: 300 });
  const out = await tx(req, async (c) => {
    await storeOr404(c, storeId);
    const product = (await c.query('SELECT id, sku, price_cents FROM products WHERE id = $1', [productId])).rows[0];
    if (!product) throw notFound('Product not found');
    const r = await rules(c);
    const before = (await c.query('SELECT * FROM store_product_overrides WHERE store_id = $1 AND product_id = $2 FOR UPDATE',
      [storeId, productId])).rows[0];
    let price = req.body?.price_cents === undefined ? before?.price_cents ?? null : req.body.price_cents;
    if (price !== null) {
      price = Number(price);
      if (!Number.isInteger(price) || price < 0 || price > 1_000_000_000) throw badRequest('Store price must be a whole number of cents, 0 or more');
      if (price === Number(product.price_cents)) price = null; // the same as central: no override
    }
    const available = req.body?.available === undefined ? before?.available ?? true : Boolean(req.body.available);
    const clearing = price === null && available;
    // Head office's rules. Clearing an override is always allowed: it goes back to central.
    if (!clearing) {
      if (r.mode === 'off') throw new HttpError(403, 'Head office does not allow stores to change the catalog');
      if (!available && r.mode !== 'price_and_menu' && (before?.available ?? true)) {
        throw new HttpError(403, 'Head office does not allow stores to take items off the menu');
      }
      if (price !== null && !withinLimit(price, Number(product.price_cents), r.max_pct)) {
        throw badRequest(`The store price must be within ${r.max_pct}% of the central price`, { max_pct: r.max_pct });
      }
      if (!reason) throw badRequest('Give a reason for the change; it is kept in the history');
    }
    if (clearing) {
      if (!before) return { cleared: true, unchanged: true };
      await c.query('DELETE FROM store_product_overrides WHERE id = $1', [before.id]);
      await record(c, req, { storeId, product, action: 'cleared', before, after: null, reason });
      return { cleared: true };
    }
    if (before && before.price_cents === price && before.available === available) return { ...before, unchanged: true };
    const row = (await c.query(
      `INSERT INTO store_product_overrides (tenant_id, store_id, product_id, price_cents, available, reason, updated_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6)
       ON CONFLICT (store_id, product_id) DO UPDATE SET price_cents = $3, available = $4, reason = $5, updated_by = $6, updated_at = now()
       RETURNING *`, [storeId, productId, price, available, reason, req.auth.memberId])).rows[0];
    await record(c, req, { storeId, product, action: 'set', before, after: row, reason });
    return row;
  });
  res.json(out);
});

// Back to the central catalog: every override in a store (head office or the store itself).
router.post('/:storeId/reset', manage, async (req, res) => {
  const storeId = uuid(req.params.storeId, 'store_id');
  checkStoreAccess(req, storeId);
  const reason = str(req.body?.reason, { field: 'Reason', max: 300 }) || 'Reset to the central catalog';
  res.json(await tx(req, async (c) => {
    await storeOr404(c, storeId);
    const rows = (await c.query(
      `DELETE FROM store_product_overrides o USING products p WHERE o.store_id = $1 AND p.id = o.product_id
       RETURNING o.*, p.sku, p.price_cents AS central`, [storeId])).rows;
    for (const o of rows) {
      await record(c, req, { storeId, product: { id: o.product_id, sku: o.sku, price_cents: o.central }, action: 'reset', before: o, after: null, reason });
    }
    return { reset: rows.length };
  }));
});

/** Loads a store's overrides as Map(product_id → { price_cents, available }). */
export async function storeOverrides(client, storeId, productIds = null) {
  const rows = (await client.query(
    `SELECT product_id, price_cents, available FROM store_product_overrides
      WHERE store_id = $1 AND ($2::uuid[] IS NULL OR product_id = ANY ($2))`, [storeId, productIds])).rows;
  return new Map(rows.map((r) => [r.product_id, r]));
}

export default router;
