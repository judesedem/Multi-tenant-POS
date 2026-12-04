// US-306: price lists. Prices are set per product; stores and customers are
// assigned a list; anything not on the list sells at the normal price.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { audit, badRequest, conflict, notFound, str, tx, uuid } from '../http.js';

const router = Router();
const manage = requirePermission('products.manage');

function listFields(b) {
  return {
    name: str(b?.name, { field: 'Name', required: true, max: 80 }),
    description: str(b?.description, { field: 'Description', max: 300 }),
  };
}

async function nameTaken(client, name, exceptId = null) {
  return (await client.query('SELECT 1 FROM price_lists WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2)',
    [name, exceptId])).rowCount > 0;
}

router.get('/', async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT l.*, (SELECT count(*)::int FROM price_list_items i WHERE i.price_list_id = l.id) AS items,
            (SELECT coalesce(array_agg(s.name ORDER BY s.name), '{}') FROM stores s WHERE s.price_list_id = l.id) AS stores,
            (SELECT count(*)::int FROM customers cu WHERE cu.price_list_id = l.id) AS customers
       FROM price_lists l ORDER BY lower(l.name)`)).rows));
});

router.post('/', manage, async (req, res) => {
  const f = listFields(req.body);
  const row = await tx(req, async (c) => {
    if (await nameTaken(c, f.name)) throw conflict('There is already a price list with that name');
    const r = (await c.query(
      'INSERT INTO price_lists (tenant_id, name, description) VALUES (current_tenant_id(), $1, $2) RETURNING *',
      [f.name, f.description])).rows[0];
    await audit(c, req, 'price_list.created', 'price_list', r.id, f);
    return r;
  });
  res.status(201).json(row);
});

router.put('/:id', manage, async (req, res) => {
  const id = uuid(req.params.id);
  const f = listFields(req.body);
  const row = await tx(req, async (c) => {
    if (await nameTaken(c, f.name, id)) throw conflict('There is already a price list with that name');
    const r = (await c.query('UPDATE price_lists SET name = $1, description = $2 WHERE id = $3 RETURNING *',
      [f.name, f.description, id])).rows[0];
    if (!r) throw notFound('Price list not found');
    await audit(c, req, 'price_list.updated', 'price_list', id, f);
    return r;
  });
  res.json(row);
});

// Stores and customers on the list go back to normal prices.
router.delete('/:id', manage, async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = (await c.query('DELETE FROM price_lists WHERE id = $1 RETURNING name', [id])).rows[0];
    if (!r) throw notFound('Price list not found');
    await audit(c, req, 'price_list.deleted', 'price_list', id, { name: r.name });
  });
  res.status(204).end();
});

/** Every sellable product with its normal price and its price on this list (null if not on it). */
router.get('/:id/items', manage, async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, async (c) => {
    const list = (await c.query('SELECT * FROM price_lists WHERE id = $1', [id])).rows[0];
    if (!list) throw notFound('Price list not found');
    const items = (await c.query(
      `SELECT p.id AS product_id, p.name, p.variant_name, p.sku, p.price_cents, p.cost_cents, i.price_cents AS list_price_cents,
              cat.name AS category_name
         FROM products p LEFT JOIN price_list_items i ON i.product_id = p.id AND i.price_list_id = $1
         LEFT JOIN categories cat ON cat.id = p.category_id
        WHERE p.active OR i.product_id IS NOT NULL
        ORDER BY cat.sort_order NULLS LAST, p.name, p.variant_name`, [id])).rows;
    return { ...list, items };
  }));
});

/**
 * Set prices on the list. items: [{ product_id, price }], where price is an
 * amount like "12.50"; an empty price takes the product off the list.
 */
router.put('/:id/items', manage, async (req, res) => {
  const id = uuid(req.params.id);
  const items = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!items || items.length > 5000) throw badRequest('Send the prices to change as items');
  const out = await tx(req, async (c) => {
    if (!(await c.query('SELECT 1 FROM price_lists WHERE id = $1', [id])).rowCount) throw notFound('Price list not found');
    let set = 0;
    let removed = 0;
    const changes = [];
    for (const it of items) {
      const productId = uuid(it.product_id, 'product_id');
      const before = (await c.query('SELECT price_cents FROM price_list_items WHERE price_list_id = $1 AND product_id = $2',
        [id, productId])).rows[0]?.price_cents ?? null;
      if (it.price === '' || it.price == null) {
        if (before != null) {
          await c.query('DELETE FROM price_list_items WHERE price_list_id = $1 AND product_id = $2', [id, productId]);
          removed++;
          changes.push({ product_id: productId, from: before, to: null });
        }
        continue;
      }
      const n = Number(it.price);
      if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw badRequest('Prices must be positive amounts');
      const cents = Math.round(n * 100);
      if (cents === before) continue;
      const ok = (await c.query(
        `INSERT INTO price_list_items (tenant_id, price_list_id, product_id, price_cents)
         SELECT current_tenant_id(), $1, id, $3 FROM products WHERE id = $2
         ON CONFLICT (price_list_id, product_id) DO UPDATE SET price_cents = EXCLUDED.price_cents, updated_at = now()`,
        [id, productId, cents])).rowCount;
      if (!ok) throw badRequest('A product in the list no longer exists');
      set++;
      changes.push({ product_id: productId, from: before, to: cents });
    }
    if (changes.length) await audit(c, req, 'price_list.prices_changed', 'price_list', id, { changes: changes.slice(0, 200) });
    return { set, removed };
  });
  res.json(out);
});

export default router;
