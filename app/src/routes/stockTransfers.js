// US-606: stock transfers between stores. A draft is dispatched (stock leaves
// the sending store and is in transit, so it cannot be sold anywhere), then
// received (what arrived is added to the receiving store; a shortfall is
// recorded). Cancelling a transfer in transit puts the stock back.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { audit, badRequest, conflict, int, notFound, str, tx, uuid } from '../http.js';
import { moveStock } from '../inventory.js';

const router = Router();
router.use(requirePermission('inventory.manage'));

const SUMMARY = `SELECT t.*, sf.name AS from_store_name, st.name AS to_store_name,
    uc.full_name AS created_by_name, ud.full_name AS dispatched_by_name, ur.full_name AS received_by_name,
    (SELECT count(*)::int FROM stock_transfer_lines l WHERE l.transfer_id = t.id) AS lines,
    (SELECT coalesce(sum(qty_sent), 0)::int FROM stock_transfer_lines l WHERE l.transfer_id = t.id) AS units_sent,
    (SELECT sum(qty_received)::int FROM stock_transfer_lines l WHERE l.transfer_id = t.id) AS units_received,
    (SELECT coalesce(sum(qty_sent * unit_cost_cents), 0)::bigint FROM stock_transfer_lines l WHERE l.transfer_id = t.id)::float8 AS value_cents
  FROM stock_transfers t JOIN stores sf ON sf.id = t.from_store_id JOIN stores st ON st.id = t.to_store_id
  LEFT JOIN memberships mc ON mc.id = t.created_by LEFT JOIN users uc ON uc.id = mc.user_id
  LEFT JOIN memberships md ON md.id = t.dispatched_by LEFT JOIN users ud ON ud.id = md.user_id
  LEFT JOIN memberships mr ON mr.id = t.received_by LEFT JOIN users ur ON ur.id = mr.user_id`;

async function load(c, id) {
  const t = (await c.query(`${SUMMARY} WHERE t.id = $1`, [id])).rows[0];
  if (!t) throw notFound('Transfer not found');
  t.items = (await c.query(
    `SELECT l.product_id, p.name, p.variant_name, p.sku, p.barcode, l.qty_sent, l.qty_received, l.unit_cost_cents,
            coalesce(sf.qty, 0) AS from_qty, coalesce(st.qty, 0) AS to_qty
       FROM stock_transfer_lines l JOIN products p ON p.id = l.product_id
       LEFT JOIN stock_levels sf ON sf.product_id = l.product_id AND sf.store_id = $2
       LEFT JOIN stock_levels st ON st.product_id = l.product_id AND st.store_id = $3
      WHERE l.transfer_id = $1 ORDER BY p.name, p.variant_name`, [id, t.from_store_id, t.to_store_id])).rows;
  t.value_cents = Number(t.value_cents);
  return t;
}

async function lock(c, id) {
  const t = (await c.query('SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!t) throw notFound('Transfer not found');
  return t;
}

async function draftInput(c, b) {
  const from = uuid(b.from_store_id, 'from_store_id');
  const to = uuid(b.to_store_id, 'to_store_id');
  if (from === to) throw badRequest('Choose two different stores');
  const n = (await c.query('SELECT count(*)::int AS n FROM stores WHERE id = ANY($1::uuid[])', [[from, to]])).rows[0].n;
  if (n !== 2) throw notFound('Store not found');
  const raw = Array.isArray(b.lines) ? b.lines : [];
  if (!raw.length || raw.length > 500) throw badRequest('Add between 1 and 500 products');
  const lines = new Map();
  for (const l of raw) {
    const productId = uuid(l.product_id, 'product_id');
    const qty = int(l.qty, { field: 'Quantity', min: 1, max: 1_000_000 });
    lines.set(productId, (lines.get(productId) || 0) + qty);
  }
  const products = (await c.query(
    `SELECT id, name, track_stock, cost_cents, EXISTS (SELECT 1 FROM products v WHERE v.parent_id = p.id) AS has_variants
       FROM products p WHERE id = ANY($1::uuid[])`, [[...lines.keys()]])).rows;
  if (products.length !== lines.size) throw notFound('Product not found');
  const bad = products.find((p) => !p.track_stock || p.has_variants);
  if (bad) throw badRequest(`"${bad.name}" does not track stock${bad.has_variants ? ' itself: transfer its variants' : ''}`);
  return { from, to, note: str(b.note, { field: 'Note', max: 300 }),
    lines: products.map((p) => ({ product_id: p.id, qty: lines.get(p.id), unit_cost_cents: p.cost_cents })) };
}

async function writeLines(c, id, lines) {
  await c.query('DELETE FROM stock_transfer_lines WHERE transfer_id = $1', [id]);
  for (const l of lines) {
    await c.query(
      `INSERT INTO stock_transfer_lines (tenant_id, transfer_id, product_id, qty_sent, unit_cost_cents)
       VALUES (current_tenant_id(), $1, $2, $3, $4)`, [id, l.product_id, l.qty, l.unit_cost_cents]);
  }
}

router.get('/', async (req, res) => {
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  const status = ['draft', 'in_transit', 'received', 'cancelled'].includes(req.query.status) ? req.query.status : null;
  res.json(await tx(req, async (c) => (await c.query(
    `${SUMMARY} WHERE ($1::uuid IS NULL OR t.from_store_id = $1 OR t.to_store_id = $1) AND ($2::text IS NULL OR t.status = $2)
      ORDER BY CASE t.status WHEN 'in_transit' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, t.created_at DESC LIMIT 200`,
    [storeId, status])).rows.map((t) => ({ ...t, value_cents: Number(t.value_cents) }))));
});

// Stock in transit per product, into and out of a store (shown on the inventory page).
router.get('/in-transit', async (req, res) => {
  const storeId = uuid(req.query.store_id, 'store_id');
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT l.product_id, sum(l.qty_sent) FILTER (WHERE t.to_store_id = $1)::int AS incoming,
            sum(l.qty_sent) FILTER (WHERE t.from_store_id = $1)::int AS outgoing
       FROM stock_transfers t JOIN stock_transfer_lines l ON l.transfer_id = t.id
      WHERE t.status = 'in_transit' AND $1 IN (t.from_store_id, t.to_store_id) GROUP BY l.product_id`, [storeId])).rows));
});

router.get('/:id', async (req, res) => {
  res.json(await tx(req, (c) => load(c, uuid(req.params.id))));
});

router.post('/', async (req, res) => {
  const out = await tx(req, async (c) => {
    const d = await draftInput(c, req.body || {});
    const { transfer_seq: seq } = (await c.query('UPDATE tenants SET transfer_seq = transfer_seq + 1 RETURNING transfer_seq')).rows[0];
    const t = (await c.query(
      `INSERT INTO stock_transfers (tenant_id, transfer_no, from_store_id, to_store_id, note, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5) RETURNING id, transfer_no`,
      [`TR-${String(seq).padStart(4, '0')}`, d.from, d.to, d.note, req.auth.memberId])).rows[0];
    await writeLines(c, t.id, d.lines);
    await audit(c, req, 'stock_transfer.created', 'stock_transfer', t.id, { transfer_no: t.transfer_no, lines: d.lines.length });
    return load(c, t.id);
  });
  res.status(201).json(out);
});

router.put('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, async (c) => {
    const t = await lock(c, id);
    if (t.status !== 'draft') throw conflict('Only a draft transfer can be changed');
    const d = await draftInput(c, req.body || {});
    await c.query('UPDATE stock_transfers SET from_store_id = $2, to_store_id = $3, note = $4 WHERE id = $1', [id, d.from, d.to, d.note]);
    await writeLines(c, id, d.lines);
    await audit(c, req, 'stock_transfer.updated', 'stock_transfer', id, { lines: d.lines.length });
    return load(c, id);
  }));
});

// Dispatch: stock leaves the sending store. Refused if it does not have enough.
router.post('/:id/dispatch', async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, async (c) => {
    const t = await lock(c, id);
    if (t.status !== 'draft') throw conflict('This transfer has already been dispatched or closed');
    const lines = (await c.query(
      `SELECT p.*, l.qty_sent FROM stock_transfer_lines l JOIN products p ON p.id = l.product_id WHERE l.transfer_id = $1 ORDER BY p.id`, [id])).rows; // F9: id order
    const to = (await c.query('SELECT name FROM stores WHERE id = $1', [t.to_store_id])).rows[0];
    for (const l of lines) {
      await moveStock(c, { storeId: t.from_store_id, product: l, change: -l.qty_sent, reason: 'transfer_out',
        memberId: req.auth.memberId, note: `${t.transfer_no} to ${to.name}`, transferId: id });
    }
    await c.query(`UPDATE stock_transfers SET status = 'in_transit', dispatched_by = $2, dispatched_at = now() WHERE id = $1`,
      [id, req.auth.memberId]);
    await audit(c, req, 'stock_transfer.dispatched', 'stock_transfer', id, { transfer_no: t.transfer_no,
      units: lines.reduce((s, l) => s + l.qty_sent, 0) });
    return load(c, id);
  }));
});

// Receive: what arrived goes into the receiving store. Missing items need a note.
router.post('/:id/receive', async (req, res) => {
  const id = uuid(req.params.id);
  const b = req.body || {};
  res.json(await tx(req, async (c) => {
    const t = await lock(c, id);
    if (t.status !== 'in_transit') throw conflict(t.status === 'draft' ? 'Dispatch the transfer before receiving it' : 'This transfer is closed');
    const given = new Map((Array.isArray(b.lines) ? b.lines : []).map((l) => [uuid(l.product_id, 'product_id'),
      int(l.qty_received, { field: 'Quantity received', min: 0, max: 1_000_000 })]));
    const lines = (await c.query(
      `SELECT p.*, l.qty_sent FROM stock_transfer_lines l JOIN products p ON p.id = l.product_id WHERE l.transfer_id = $1 ORDER BY p.id`, [id])).rows; // F9: id order
    for (const pid of given.keys()) if (!lines.some((l) => l.id === pid)) throw badRequest('That product is not part of this transfer');
    const from = (await c.query('SELECT name FROM stores WHERE id = $1', [t.from_store_id])).rows[0];
    let short = 0;
    for (const l of lines) {
      const got = given.has(l.id) ? given.get(l.id) : l.qty_sent;
      if (got > l.qty_sent) throw badRequest(`More "${l.name}" received than was sent (${l.qty_sent})`);
      short += l.qty_sent - got;
      await c.query('UPDATE stock_transfer_lines SET qty_received = $3 WHERE transfer_id = $1 AND product_id = $2', [id, l.id, got]);
      if (got) {
        await moveStock(c, { storeId: t.to_store_id, product: l, change: got, reason: 'transfer_in',
          memberId: req.auth.memberId, note: `${t.transfer_no} from ${from.name}`, transferId: id });
      }
    }
    const note = str(b.note, { field: 'Note', max: 300 });
    if (short && !note) throw badRequest('Some items did not arrive. Add a note saying what happened.');
    await c.query(`UPDATE stock_transfers SET status = 'received', received_by = $2, received_at = now(), receive_note = $3 WHERE id = $1`,
      [id, req.auth.memberId, note]);
    await audit(c, req, 'stock_transfer.received', 'stock_transfer', id, { transfer_no: t.transfer_no, units_short: short });
    return load(c, id);
  }));
});

// Cancel: a draft simply closes; stock in transit goes back to the sending store.
router.post('/:id/cancel', async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, async (c) => {
    const t = await lock(c, id);
    if (!['draft', 'in_transit'].includes(t.status)) throw conflict('This transfer is already closed');
    if (t.status === 'in_transit') {
      const lines = (await c.query(
        `SELECT p.*, l.qty_sent FROM stock_transfer_lines l JOIN products p ON p.id = l.product_id WHERE l.transfer_id = $1 ORDER BY p.id`, [id])).rows; // F9: id order
      for (const l of lines) {
        await moveStock(c, { storeId: t.from_store_id, product: l, change: l.qty_sent, reason: 'transfer_in',
          memberId: req.auth.memberId, note: `${t.transfer_no} cancelled, returned`, transferId: id });
      }
    }
    await c.query(`UPDATE stock_transfers SET status = 'cancelled', cancelled_by = $2, cancelled_at = now() WHERE id = $1`, [id, req.auth.memberId]);
    await audit(c, req, 'stock_transfer.cancelled', 'stock_transfer', id, { transfer_no: t.transfer_no, was: t.status });
    return load(c, id);
  }));
});

export default router;
