// EP-06: stock levels per store (US-601), adjustments (US-602), low stock (US-603).
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { audit, badRequest, int, notFound, str, tx, uuid } from '../http.js';
import { moveStock } from '../inventory.js';

const router = Router();
router.use(requirePermission('inventory.manage'));

export const ADJUST_REASONS = {
  received: 'Delivery received',
  count: 'Stock count',
  damaged: 'Damaged',
  lost: 'Lost or stolen',
  returned: 'Returned to supplier',
  other: 'Other',
};

// Variants are stocked; a parent product that only groups variants is not.
const STOCKED = 'p.track_stock AND NOT EXISTS (SELECT 1 FROM products v WHERE v.parent_id = p.id)';

router.get('/', async (req, res) => {
  const storeId = uuid(req.query.store_id, 'store_id');
  const q = req.query.q ? `%${String(req.query.q).toLowerCase()}%` : null;
  const lowOnly = req.query.low === '1';
  const rows = await tx(req, async (c) => {
    if (!(await c.query('SELECT 1 FROM stores WHERE id = $1', [storeId])).rowCount) throw notFound('Store not found');
    return (await c.query(
      `SELECT p.id, p.name, p.variant_name, p.sku, p.cost_cents, p.reorder_point, p.reorder_qty, p.active,
              c.name AS category_name, coalesce(sl.qty, 0) AS qty, sl.updated_at,
              (p.reorder_point IS NOT NULL AND coalesce(sl.qty, 0) <= p.reorder_point) AS low,
              coalesce(tr.incoming, 0) AS incoming, coalesce(tr.outgoing, 0) AS outgoing
         FROM products p
         LEFT JOIN LATERAL (
           SELECT sum(l.qty_sent) FILTER (WHERE t.to_store_id = $1)::int AS incoming,
                  sum(l.qty_sent) FILTER (WHERE t.from_store_id = $1)::int AS outgoing
             FROM stock_transfer_lines l JOIN stock_transfers t ON t.id = l.transfer_id
            WHERE l.product_id = p.id AND t.status = 'in_transit') tr ON true
         LEFT JOIN categories c ON c.id = p.category_id
         LEFT JOIN stock_levels sl ON sl.product_id = p.id AND sl.store_id = $1
        WHERE ${STOCKED} AND p.active
          AND ($2::text IS NULL OR lower(p.name) LIKE $2 OR lower(p.sku) LIKE $2 OR p.barcode LIKE $2)
          AND (NOT $3 OR (p.reorder_point IS NOT NULL AND coalesce(sl.qty, 0) <= p.reorder_point))
        ORDER BY low DESC, p.name, p.variant_name`, [storeId, q, lowOnly])).rows;
  });
  const totals = {
    items: rows.length,
    low: rows.filter((r) => r.low).length,
    out: rows.filter((r) => r.qty <= 0).length,
    value_cents: rows.reduce((s, r) => s + Math.max(r.qty, 0) * r.cost_cents, 0),
    incoming: rows.reduce((s, r) => s + r.incoming, 0),
    outgoing: rows.reduce((s, r) => s + r.outgoing, 0),
  };
  res.json({ rows, totals, reasons: ADJUST_REASONS });
});

// US-602: record a delivery, damage, loss... ("change"), or set the counted quantity ("count").
router.post('/adjustments', async (req, res) => {
  const b = req.body || {};
  const storeId = uuid(b.store_id, 'store_id');
  const productId = uuid(b.product_id, 'product_id');
  const mode = b.mode === 'count' ? 'count' : 'change';
  const reason = mode === 'count' ? 'count' : String(b.reason || '');
  if (!ADJUST_REASONS[reason]) throw badRequest('Choose a reason for the adjustment');
  const note = str(b.note, { field: 'Note', max: 200 });
  if (reason === 'other' && !note) throw badRequest('Add a note explaining the adjustment');

  const out = await tx(req, async (client) => {
    if (!(await client.query('SELECT 1 FROM stores WHERE id = $1', [storeId])).rowCount) throw notFound('Store not found');
    const product = (await client.query('SELECT * FROM products WHERE id = $1', [productId])).rows[0];
    if (!product) throw notFound('Product not found');
    if (!product.track_stock) throw badRequest('Stock is not tracked for this product. Turn it on in Products first.');
    const current = (await client.query(
      'SELECT qty FROM stock_levels WHERE store_id = $1 AND product_id = $2 FOR UPDATE', [storeId, productId])).rows[0]?.qty ?? 0;
    let change;
    if (mode === 'count') {
      change = int(b.qty, { field: 'Counted quantity', min: 0, max: 1_000_000 }) - current;
    } else {
      change = int(b.qty, { field: 'Quantity', min: -1_000_000, max: 1_000_000 });
      // Damage, loss and returns only ever take stock away.
      if (['damaged', 'lost', 'returned'].includes(reason)) change = -Math.abs(change);
      if (reason === 'received') change = Math.abs(change);
    }
    if (change === 0) return { before: current, after: current, change: 0 };
    // An adjustment records reality, so it may take stock below zero.
    const move = await moveStock(client, { storeId, product, change, reason, note, memberId: req.auth.memberId,
      allowNegative: true });
    await audit(client, req, 'stock.adjusted', 'product', productId,
      { store_id: storeId, reason, change, before: move.before, after: move.after, note });
    return { before: move.before, after: move.after, change };
  });
  res.status(201).json(out);
});

router.get('/movements', async (req, res) => {
  const productId = uuid(req.query.product_id, 'product_id');
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT sm.id, sm.change, sm.qty_after, sm.reason, sm.note, sm.created_at, st.name AS store_name,
            s.receipt_no, u.full_name AS member_name
       FROM stock_movements sm
       JOIN stores st ON st.id = sm.store_id
       LEFT JOIN sales s ON s.id = sm.sale_id
       LEFT JOIN memberships m ON m.id = sm.member_id
       LEFT JOIN users u ON u.id = m.user_id
      WHERE sm.product_id = $1 AND ($2::uuid IS NULL OR sm.store_id = $2)
      ORDER BY sm.created_at DESC, sm.id DESC LIMIT 200`, [productId, storeId])).rows));
});

export default router;
