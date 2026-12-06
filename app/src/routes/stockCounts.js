// US-605: full and cycle stock counts, entered on a tablet (scan or type) or
// on a printed sheet, with a variance report showing the value impact.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { audit, badRequest, conflict, int, notFound, str, tx, uuid } from '../http.js';
import { moveStock } from '../inventory.js';
import { pdfReport } from '../pdf.js';
import { reportCsv } from './reports.js';

const router = Router();
router.use(requirePermission('inventory.manage'));

const STOCKED = 'p.track_stock AND p.active AND NOT EXISTS (SELECT 1 FROM products v WHERE v.parent_id = p.id)';
const label = (r) => (r.variant_name ? `${r.name} (${r.variant_name})` : r.name);

const SUMMARY = `SELECT c.*, s.name AS store_name, us.full_name AS started_by_name, uc.full_name AS completed_by_name,
    (SELECT count(*)::int FROM stock_count_lines l WHERE l.count_id = c.id) AS lines,
    (SELECT count(*)::int FROM stock_count_lines l WHERE l.count_id = c.id AND l.counted_qty IS NOT NULL) AS counted
  FROM stock_counts c JOIN stores s ON s.id = c.store_id
  LEFT JOIN memberships ms ON ms.id = c.started_by LEFT JOIN users us ON us.id = ms.user_id
  LEFT JOIN memberships mc ON mc.id = c.completed_by LEFT JOIN users uc ON uc.id = mc.user_id`;

async function getCount(c, id, lock = false) {
  const row = (await c.query(`SELECT * FROM stock_counts WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!row) throw notFound('Stock count not found');
  return row;
}

router.get('/', async (req, res) => {
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  res.json(await tx(req, async (c) => (await c.query(
    `${SUMMARY} WHERE ($1::uuid IS NULL OR c.store_id = $1) ORDER BY c.status = 'counting' DESC, c.started_at DESC LIMIT 100`, [storeId])).rows));
});

router.post('/', async (req, res) => {
  const b = req.body || {};
  const storeId = uuid(b.store_id, 'store_id');
  const kind = b.kind === 'cycle' ? 'cycle' : 'full';
  const categoryId = b.category_id ? uuid(b.category_id, 'category_id') : null;
  const productIds = Array.isArray(b.product_ids) ? b.product_ids.map((p) => uuid(p, 'product_id')) : [];
  if (kind === 'cycle' && !categoryId && !productIds.length) throw badRequest('A cycle count needs a category or some products');
  const out = await tx(req, async (c) => {
    const store = (await c.query('SELECT name FROM stores WHERE id = $1', [storeId])).rows[0];
    if (!store) throw notFound('Store not found');
    if ((await c.query("SELECT 1 FROM stock_counts WHERE store_id = $1 AND status = 'counting'", [storeId])).rowCount) {
      throw conflict(`A count is already in progress at ${store.name}. Finish or cancel it first.`);
    }
    const name = str(b.name, { field: 'Name', max: 80 })
      || `${kind === 'full' ? 'Full count' : 'Cycle count'} ${new Date().toISOString().slice(0, 10)}`;
    const count = (await c.query(
      `INSERT INTO stock_counts (tenant_id, store_id, name, kind, blind, note, started_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6) RETURNING *`,
      [storeId, name, kind, b.blind !== false, str(b.note, { field: 'Note', max: 300 }), req.auth.memberId])).rows[0];
    const n = (await c.query(
      `INSERT INTO stock_count_lines (tenant_id, count_id, product_id, unit_cost_cents)
       SELECT current_tenant_id(), $1, p.id, p.cost_cents FROM products p
        WHERE ${STOCKED} AND ($2 = 'full' OR p.category_id = $3 OR p.id = ANY($4::uuid[]))`,
      [count.id, kind, categoryId, productIds])).rowCount;
    if (!n) throw badRequest('No stocked products match. Choose another category or products.');
    await audit(c, req, 'stock_count.started', 'stock_count', count.id, { store: store.name, kind, products: n });
    return (await c.query(`${SUMMARY} WHERE c.id = $1`, [count.id])).rows[0];
  });
  res.status(201).json(out);
});

// Lines with what has been counted. Expected quantities stay hidden during a blind count.
async function lines(c, count, { reveal }) {
  const rows = (await c.query(
    `SELECT l.product_id, p.name, p.variant_name, p.sku, p.barcode, coalesce(cat.name, '') AS category,
            l.counted_qty, l.counted_at, l.unit_cost_cents, l.expected_qty AS expected_at_count,
            coalesce(sl.qty, 0) AS system_qty
       FROM stock_count_lines l JOIN products p ON p.id = l.product_id LEFT JOIN categories cat ON cat.id = p.category_id
       LEFT JOIN stock_levels sl ON sl.product_id = l.product_id AND sl.store_id = $2
      WHERE l.count_id = $1 ORDER BY coalesce(cat.name, ''), p.name, p.variant_name`, [count.id, count.store_id])).rows;
  return rows.map((r) => {
    const expected = count.status === 'completed' || r.counted_qty != null ? r.expected_at_count : r.system_qty;
    const out = { product_id: r.product_id, label: label(r), sku: r.sku, barcode: r.barcode, category: r.category,
      counted_qty: r.counted_qty, counted_at: r.counted_at };
    if (reveal) {
      const variance = r.counted_qty == null ? null : r.counted_qty - expected;
      Object.assign(out, { expected_qty: expected, variance, unit_cost_cents: r.unit_cost_cents,
        value_cents: variance == null ? null : variance * r.unit_cost_cents });
    }
    return out;
  });
}

router.get('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, async (c) => {
    const count = (await c.query(`${SUMMARY} WHERE c.id = $1`, [id])).rows[0];
    if (!count) throw notFound('Stock count not found');
    return { ...count, items: await lines(c, count, { reveal: !count.blind || count.status !== 'counting' }) };
  }));
});

// Batch entry from a tablet: set a quantity, or add to it (one scan = +1).
router.put('/:id/lines', async (req, res) => {
  const id = uuid(req.params.id);
  const items = Array.isArray(req.body?.lines) ? req.body.lines : [];
  if (!items.length || items.length > 500) throw badRequest('Send between 1 and 500 lines');
  res.json(await tx(req, async (c) => {
    const count = await getCount(c, id, true);
    if (count.status !== 'counting') throw conflict('This count is closed');
    const out = [];
    for (const it of items) {
      let productId = it.product_id ? uuid(it.product_id, 'product_id') : null;
      if (!productId && it.barcode) {
        productId = (await c.query('SELECT id FROM products WHERE barcode = $1 OR sku = $1 LIMIT 1', [String(it.barcode)])).rows[0]?.id;
        if (!productId) throw notFound(`No product with barcode or SKU ${it.barcode}`);
      }
      const qty = int(it.qty, { field: 'Quantity', min: it.mode === 'add' ? -10000 : 0, max: 1_000_000 });
      // The system quantity is taken now, so sales during the count are not variances.
      const r = (await c.query(
        `UPDATE stock_count_lines l SET counted_qty = CASE WHEN $3 = 'add' THEN greatest(0, coalesce(l.counted_qty, 0) + $4) ELSE $4 END,
                expected_qty = coalesce((SELECT qty FROM stock_levels WHERE store_id = $5 AND product_id = $2), 0),
                counted_by = $6, counted_at = now()
          WHERE l.count_id = $1 AND l.product_id = $2 RETURNING product_id, counted_qty`,
        [id, productId, it.mode === 'add' ? 'add' : 'set', qty, count.store_id, req.auth.memberId])).rows[0];
      if (!r) throw badRequest('That product is not part of this count');
      out.push(r);
    }
    return { updated: out };
  }));
});

// Variance report, during the count (preview) or after it.
async function report(c, id) {
  const count = (await c.query(`${SUMMARY} WHERE c.id = $1`, [id])).rows[0];
  if (!count) throw notFound('Stock count not found');
  const rows = await lines(c, count, { reveal: true });
  const counted = rows.filter((r) => r.counted_qty != null);
  const sum = (xs, f) => xs.reduce((s, r) => s + f(r), 0);
  const totals = {
    counted_lines: counted.length,
    uncounted_lines: rows.length - counted.length,
    lines_with_variance: counted.filter((r) => r.variance).length,
    accuracy_pct: counted.length ? Math.round((1000 * counted.filter((r) => !r.variance).length) / counted.length) / 10 : null,
    units_short: -sum(counted, (r) => Math.min(0, r.variance)),
    units_over: sum(counted, (r) => Math.max(0, r.variance)),
    shrinkage_cents: -sum(counted, (r) => Math.min(0, r.value_cents)),
    overage_cents: sum(counted, (r) => Math.max(0, r.value_cents)),
    net_value_cents: sum(counted, (r) => r.value_cents),
    counted_value_cents: sum(counted, (r) => r.counted_qty * r.unit_cost_cents),
  };
  return { count, rows, totals };
}

router.get('/:id/report', async (req, res) => {
  const r = await tx(req, (c) => report(c, uuid(req.params.id)));
  if (req.query.format !== 'csv') return res.json(r);
  const rows = r.rows.filter((x) => req.query.all === '1' || x.counted_qty != null).map((x) => ({
    product: x.label, sku: x.sku, category: x.category, expected: x.expected_qty, counted: x.counted_qty ?? '',
    variance: x.variance ?? '', unit_cost: (x.unit_cost_cents / 100).toFixed(2), value_impact: x.value_cents == null ? '' : (x.value_cents / 100).toFixed(2) }));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="stock-count-variance-${r.count.started_at.toISOString().slice(0, 10)}.csv"`);
  res.send(reportCsv(rows));
});

// Printable count sheet (PDF) with a blank column to write in.
router.get('/:id/sheet', async (req, res) => {
  const id = uuid(req.params.id);
  const { count, items } = await tx(req, async (c) => {
    const cnt = (await c.query(`${SUMMARY} WHERE c.id = $1`, [id])).rows[0];
    if (!cnt) throw notFound('Stock count not found');
    return { count: cnt, items: await lines(c, cnt, { reveal: !cnt.blind }) };
  });
  const columns = [{ key: 'category', label: 'Category' }, { key: 'label', label: 'Product' }, { key: 'sku', label: 'SKU' },
    { key: 'barcode', label: 'Barcode' }, ...(count.blind ? [] : [{ key: 'expected_qty', label: 'Expected', align: 'right' }]),
    { key: 'blank', label: 'Counted' }];
  const pdf = pdfReport({
    title: `Count sheet: ${count.name}`,
    lines: [`${count.store_name} · ${count.kind === 'full' ? 'Full count' : 'Cycle count'} · ${items.length} products`,
      'Count everything on the shelf and in the back. Write the number in the Counted column, then enter it in TillCloud.',
      'Counted by: ______________________     Date: ____________'],
    columns,
    rows: items.map((i) => ({ ...i, expected_qty: i.expected_qty == null ? '' : String(i.expected_qty), blank: '__________' })),
    footer: `${count.name}`,
  });
  res.set('Content-Disposition', `attachment; filename="count-sheet-${id.slice(0, 8)}.pdf"`);
  res.type('application/pdf').send(pdf);
});

router.post('/:id/complete', async (req, res) => {
  const id = uuid(req.params.id);
  const uncounted = req.body?.uncounted === 'zero' ? 'zero' : 'unchanged';
  const out = await tx(req, async (c) => {
    const count = await getCount(c, id, true);
    if (count.status !== 'counting') throw conflict('This count is already closed');
    if (uncounted === 'zero' && count.kind !== 'full') throw badRequest('Only a full count can set uncounted items to zero');
    if (uncounted === 'zero') {
      // Nothing found on the shelf: counted as zero against the quantity now.
      await c.query(
        `UPDATE stock_count_lines l SET counted_qty = 0, counted_at = now(), counted_by = $3,
                expected_qty = coalesce((SELECT qty FROM stock_levels WHERE store_id = $2 AND product_id = l.product_id), 0)
          WHERE l.count_id = $1 AND l.counted_qty IS NULL`, [id, count.store_id, req.auth.memberId]);
    }
    const toAdjust = (await c.query(
      `SELECT p.id, p.name, p.variant_name, p.sku, p.reorder_point, l.counted_qty, l.expected_qty FROM stock_count_lines l JOIN products p ON p.id = l.product_id
        WHERE l.count_id = $1 AND l.counted_qty IS NOT NULL AND l.counted_qty <> l.expected_qty ORDER BY p.id`, [id])).rows; // F9: id order
    for (const l of toAdjust) {
      await moveStock(c, { storeId: count.store_id, product: l, change: l.counted_qty - l.expected_qty, reason: 'count',
        memberId: req.auth.memberId, note: count.name, allowNegative: true });
    }
    // Lines never counted keep the quantity at completion as their "expected", for the record.
    await c.query(
      `UPDATE stock_count_lines l SET expected_qty = coalesce((SELECT qty FROM stock_levels WHERE store_id = $2 AND product_id = l.product_id), 0)
        WHERE l.count_id = $1 AND l.counted_qty IS NULL`, [id, count.store_id]);
    await c.query(`UPDATE stock_counts SET status = 'completed', completed_by = $2, completed_at = now(), uncounted = $3 WHERE id = $1`,
      [id, req.auth.memberId, uncounted]);
    const r = await report(c, id);
    await audit(c, req, 'stock_count.completed', 'stock_count', id, { adjusted: toAdjust.length, uncounted,
      net_value_cents: r.totals.net_value_cents, shrinkage_cents: r.totals.shrinkage_cents });
    return r;
  });
  res.json(out);
});

router.post('/:id/cancel', async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = await c.query("UPDATE stock_counts SET status = 'cancelled', completed_by = $2, completed_at = now() WHERE id = $1 AND status = 'counting'",
      [id, req.auth.memberId]);
    if (!r.rowCount) throw conflict('Only a count in progress can be cancelled');
    await audit(c, req, 'stock_count.cancelled', 'stock_count', id, {});
  });
  res.status(204).end();
});

export default router;
