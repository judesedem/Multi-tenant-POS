// US-604: suppliers, purchase orders and receiving stock against them.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { HttpError, audit, badRequest, conflict, date, int, notFound, str, tx, uuid } from '../http.js';
import { moveStock, byProductId } from '../inventory.js';
import { sendMail } from '../mailer.js';

const router = Router();
router.use(requirePermission('inventory.manage'));

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function cents(value, field) {
  const n = Number(value);
  if (value === '' || value == null || !Number.isFinite(n) || n < 0 || n > 10_000_000) {
    throw badRequest(`${field} must be a positive amount`);
  }
  return Math.round(n * 100);
}

// ---------------------------------------------------------------- suppliers

function supplierFields(b) {
  const f = {
    name: str(b.name, { field: 'Supplier name', required: true, max: 120 }),
    contact_name: str(b.contact_name, { field: 'Contact', max: 120 }),
    email: str(b.email, { field: 'Email', max: 200 }).toLowerCase(),
    phone: str(b.phone, { field: 'Phone', max: 40 }),
    notes: str(b.notes, { field: 'Notes', max: 500 }),
    active: b.active === undefined ? true : Boolean(b.active),
  };
  if (f.email && !EMAIL.test(f.email)) throw badRequest('Supplier email is not valid');
  return f;
}

const duplicateName = (err) => {
  if (err.code === '23505') throw conflict('A supplier with that name already exists');
  throw err;
};

router.get('/suppliers', async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT s.*, (SELECT count(*)::int FROM purchase_orders po WHERE po.supplier_id = s.id) AS orders
       FROM suppliers s ORDER BY s.active DESC, s.name`)).rows));
});

router.post('/suppliers', async (req, res) => {
  const f = supplierFields(req.body || {});
  const row = await tx(req, async (c) => {
    const r = (await c.query(
      `INSERT INTO suppliers (tenant_id, name, contact_name, email, phone, notes, active)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6) RETURNING *`, Object.values(f)).catch(duplicateName)).rows[0];
    await audit(c, req, 'supplier.created', 'supplier', r.id, { name: r.name });
    return r;
  });
  res.status(201).json(row);
});

router.put('/suppliers/:id', async (req, res) => {
  const id = uuid(req.params.id);
  const f = supplierFields(req.body || {});
  const row = await tx(req, async (c) => {
    const r = (await c.query(
      `UPDATE suppliers SET name=$1, contact_name=$2, email=$3, phone=$4, notes=$5, active=$6 WHERE id=$7 RETURNING *`,
      [...Object.values(f), id]).catch(duplicateName)).rows[0];
    if (!r) throw notFound('Supplier not found');
    await audit(c, req, 'supplier.updated', 'supplier', id, f);
    return r;
  });
  res.json(row);
});

// ---------------------------------------------------------------- purchase orders

async function loadOrder(client, id, { lock = false } = {}) {
  const po = (await client.query(
    `SELECT po.*, s.name AS supplier_name, s.email AS supplier_email, s.phone AS supplier_phone,
            st.name AS store_name, u.full_name AS created_by_name
       FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       JOIN stores st ON st.id = po.store_id
       LEFT JOIN memberships m ON m.id = po.created_by LEFT JOIN users u ON u.id = m.user_id
      WHERE po.id = $1 ${lock ? 'FOR UPDATE OF po' : ''}`, [id])).rows[0];
  if (!po) throw notFound('Purchase order not found');
  po.lines = (await client.query(
    `SELECT l.*, p.name, p.variant_name, p.sku, p.cost_cents AS current_cost_cents, p.track_stock,
            coalesce(sl.qty, 0) AS on_hand
       FROM purchase_order_lines l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN stock_levels sl ON sl.product_id = l.product_id AND sl.store_id = $2
      WHERE l.purchase_order_id = $1 ORDER BY p.name, p.variant_name`, [id, po.store_id])).rows;
  po.total_cents = po.lines.reduce((s, l) => s + l.qty_ordered * l.unit_cost_cents, 0);
  po.received_cents = po.lines.reduce((s, l) => s + l.qty_received * l.unit_cost_cents, 0);
  return po;
}

router.get('/orders', async (req, res) => {
  const statuses = ['draft', 'sent', 'partially_received', 'received', 'closed'];
  const status = req.query.status === 'open' ? ['sent', 'partially_received']
    : statuses.includes(req.query.status) ? [req.query.status] : statuses;
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT po.id, po.po_number, po.status, po.expected_on, po.created_at, po.sent_at, po.received_at,
            s.name AS supplier_name, st.name AS store_name,
            count(l.id)::int AS lines,
            coalesce(sum(l.qty_ordered * l.unit_cost_cents), 0)::int AS total_cents,
            coalesce(sum(l.qty_ordered), 0)::int AS qty_ordered,
            coalesce(sum(l.qty_received), 0)::int AS qty_received
       FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       JOIN stores st ON st.id = po.store_id
       LEFT JOIN purchase_order_lines l ON l.purchase_order_id = po.id
      WHERE po.status = ANY($1)
      GROUP BY po.id, s.name, st.name
      ORDER BY po.created_at DESC LIMIT 300`, [status])).rows));
});

router.get('/orders/:id', async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, (c) => loadOrder(c, id)));
});

/** Validates header and lines of a draft; checks references under RLS. */
async function draftInput(client, b) {
  const supplierId = uuid(b.supplier_id, 'supplier_id');
  const storeId = uuid(b.store_id, 'store_id');
  if (!(await client.query('SELECT 1 FROM suppliers WHERE id = $1 AND active', [supplierId])).rowCount) {
    throw badRequest('Choose an active supplier');
  }
  if (!(await client.query('SELECT 1 FROM stores WHERE id = $1 AND active', [storeId])).rowCount) {
    throw badRequest('Choose a store to deliver to');
  }
  if (!Array.isArray(b.lines) || !b.lines.length) throw badRequest('Add at least one product to the order');
  if (b.lines.length > 500) throw badRequest('An order can have at most 500 lines');
  const lines = b.lines.map((l) => ({
    product_id: uuid(l.product_id, 'product_id'),
    qty: int(l.qty, { field: 'Quantity', min: 1, max: 1_000_000 }),
    unit_cost_cents: cents(l.unit_cost, 'Unit cost'),
  }));
  const ids = lines.map((l) => l.product_id);
  if (new Set(ids).size !== ids.length) throw badRequest('Each product can appear only once in an order');
  const found = (await client.query(
    'SELECT id FROM products WHERE id = ANY($1::uuid[]) AND track_stock', [ids])).rowCount;
  if (found !== ids.length) throw badRequest('Only products that track stock can be ordered');
  return {
    supplierId, storeId, lines,
    expectedOn: date(b.expected_on, null),
    note: str(b.note, { field: 'Note', max: 500 }),
  };
}

async function writeLines(client, poId, lines) {
  await client.query('DELETE FROM purchase_order_lines WHERE purchase_order_id = $1', [poId]);
  for (const l of lines) {
    await client.query(
      `INSERT INTO purchase_order_lines (tenant_id, purchase_order_id, product_id, qty_ordered, unit_cost_cents)
       VALUES (current_tenant_id(), $1, $2, $3, $4)`, [poId, l.product_id, l.qty, l.unit_cost_cents]);
  }
}

router.post('/orders', async (req, res) => {
  const po = await tx(req, async (client) => {
    const d = await draftInput(client, req.body || {});
    const { po_seq: seq } = (await client.query('UPDATE tenants SET po_seq = po_seq + 1 RETURNING po_seq')).rows[0];
    const row = (await client.query(
      `INSERT INTO purchase_orders (tenant_id, po_number, supplier_id, store_id, expected_on, note, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6) RETURNING id, po_number`,
      [`PO-${String(seq).padStart(4, '0')}`, d.supplierId, d.storeId, d.expectedOn, d.note, req.auth.memberId])).rows[0];
    await writeLines(client, row.id, d.lines);
    await audit(client, req, 'purchase_order.created', 'purchase_order', row.id, { po_number: row.po_number, lines: d.lines.length });
    return loadOrder(client, row.id);
  });
  res.status(201).json(po);
});

router.put('/orders/:id', async (req, res) => {
  const id = uuid(req.params.id);
  const po = await tx(req, async (client) => {
    const current = await loadOrder(client, id, { lock: true });
    if (current.status !== 'draft') throw conflict('Only draft orders can be edited');
    const d = await draftInput(client, req.body || {});
    await client.query(
      'UPDATE purchase_orders SET supplier_id=$1, store_id=$2, expected_on=$3, note=$4, updated_at=now() WHERE id=$5',
      [d.supplierId, d.storeId, d.expectedOn, d.note, id]);
    await writeLines(client, id, d.lines);
    await audit(client, req, 'purchase_order.updated', 'purchase_order', id, { lines: d.lines.length });
    return loadOrder(client, id);
  });
  res.json(po);
});

router.delete('/orders/:id', async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (client) => {
    const po = await loadOrder(client, id, { lock: true });
    if (po.status !== 'draft') throw conflict('Only draft orders can be deleted. Close it instead.');
    await client.query('DELETE FROM purchase_orders WHERE id = $1', [id]);
    await audit(client, req, 'purchase_order.deleted', 'purchase_order', id, { po_number: po.po_number });
  });
  res.status(204).end();
});

// Marks the order as sent and emails it to the supplier if they have an address.
router.post('/orders/:id/send', async (req, res) => {
  const id = uuid(req.params.id);
  const { po, business } = await tx(req, async (client) => {
    const current = await loadOrder(client, id, { lock: true });
    if (current.status !== 'draft') throw conflict('This order has already been sent');
    await client.query("UPDATE purchase_orders SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1", [id]);
    await audit(client, req, 'purchase_order.sent', 'purchase_order', id,
      { po_number: current.po_number, emailed_to: current.supplier_email || null });
    const t = (await client.query('SELECT name, address, phone, currency FROM tenants')).rows[0];
    return { po: await loadOrder(client, id), business: t };
  });
  if (po.supplier_email) {
    const money = (c) => `${business.currency} ${(c / 100).toFixed(2)}`;
    const lines = po.lines.map((l) => `  ${l.qty_ordered} x ${l.name}${l.variant_name ? ` (${l.variant_name})` : ''}`
      + ` [${l.sku}] @ ${money(l.unit_cost_cents)} = ${money(l.qty_ordered * l.unit_cost_cents)}`).join('\n');
    sendMail({
      to: po.supplier_email,
      subject: `Purchase order ${po.po_number} from ${business.name}`,
      text: `Hello ${po.supplier_name},\n\nPlease supply the following${po.expected_on ? ` by ${po.expected_on}` : ''}:\n\n`
        + `${lines}\n\nTotal: ${money(po.total_cents)}\n\nDeliver to: ${business.name}, ${po.store_name}`
        + `${business.address ? `, ${business.address}` : ''}${business.phone ? `\nPhone: ${business.phone}` : ''}`
        + `${po.note ? `\n\nNote: ${po.note}` : ''}\n`,
    }).catch((err) => console.error('[purchasing] supplier email failed:', err.message));
  }
  res.json(po);
});

/**
 * Receives a delivery (all or part of the order). Stock goes into the order's
 * store and each product's cost becomes the weighted average of the stock on
 * hand and the stock received.
 */
router.post('/orders/:id/receive', async (req, res) => {
  const id = uuid(req.params.id);
  const b = req.body || {};
  if (!Array.isArray(b.lines) || !b.lines.length) throw badRequest('Enter the quantities received');
  const note = str(b.note, { field: 'Note', max: 200 });
  const po = await tx(req, async (client) => {
    const current = await loadOrder(client, id, { lock: true });
    if (!['sent', 'partially_received'].includes(current.status)) {
      throw conflict(current.status === 'draft' ? 'Send the order before receiving it'
        : `This order is ${current.status.replace('_', ' ')} and cannot receive more stock`);
    }
    const received = [];
    for (const r of b.lines) {
      const line = current.lines.find((l) => l.id === r.line_id);
      if (!line) throw badRequest('A received line does not belong to this order');
      const qty = int(r.qty, { field: 'Quantity received', min: 0, max: 1_000_000 });
      if (!qty) continue;
      const remaining = line.qty_ordered - line.qty_received;
      if (qty > remaining) {
        throw badRequest(`Only ${remaining} of "${line.name}${line.variant_name ? ` (${line.variant_name})` : ''}" are still due`);
      }
      const unitCost = r.unit_cost === undefined || r.unit_cost === '' ? line.unit_cost_cents : cents(r.unit_cost, 'Unit cost');
      received.push({ line, qty, unitCost });
    }
    if (!received.length) throw badRequest('Enter the quantities received');

    // F9: products (and their stock) locked in id order, as every other stock change does.
    received.sort((a, b) => byProductId(a.line.product_id, b.line.product_id));
    for (const { line, qty, unitCost } of received) {
      const product = (await client.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [line.product_id])).rows[0];
      // Weighted average cost across all stores, counting only stock actually on hand.
      const onHand = Number((await client.query(
        'SELECT coalesce(sum(greatest(qty, 0)), 0) AS n FROM stock_levels WHERE product_id = $1', [product.id])).rows[0].n);
      const newCost = Math.round((onHand * product.cost_cents + qty * unitCost) / (onHand + qty));
      if (newCost !== product.cost_cents) {
        await client.query('UPDATE products SET cost_cents = $1, updated_at = now() WHERE id = $2', [newCost, product.id]);
        await audit(client, req, 'product.cost_changed', 'product', product.id,
          { from: product.cost_cents, to: newCost, po_number: current.po_number });
      }
      await client.query(
        'UPDATE purchase_order_lines SET qty_received = qty_received + $1, unit_cost_cents = $2 WHERE id = $3',
        [qty, unitCost, line.id]);
      await moveStock(client, { storeId: current.store_id, product, change: qty, reason: 'received',
        note: [current.po_number, note].filter(Boolean).join(' · '), memberId: req.auth.memberId,
        purchaseOrderId: id, allowNegative: true });
    }
    const due = (await client.query(
      'SELECT coalesce(sum(qty_ordered - qty_received), 0)::int AS due FROM purchase_order_lines WHERE purchase_order_id = $1',
      [id])).rows[0].due;
    const status = due === 0 ? 'received' : 'partially_received';
    await client.query(
      `UPDATE purchase_orders SET status = $1, updated_at = now(),
              received_at = CASE WHEN $1 = 'received' THEN now() ELSE received_at END WHERE id = $2`, [status, id]);
    await audit(client, req, 'purchase_order.received', 'purchase_order', id, {
      po_number: current.po_number, status, note,
      lines: received.map((r) => ({ product_id: r.line.product_id, qty: r.qty, unit_cost_cents: r.unitCost })),
    });
    return loadOrder(client, id);
  });
  res.json(po);
});

// Closes an order when the rest of it is not coming.
router.post('/orders/:id/close', async (req, res) => {
  const id = uuid(req.params.id);
  const reason = str(req.body?.reason, { field: 'Reason', max: 200 });
  const po = await tx(req, async (client) => {
    const current = await loadOrder(client, id, { lock: true });
    if (!['sent', 'partially_received'].includes(current.status)) {
      throw new HttpError(409, current.status === 'draft' ? 'Delete a draft instead of closing it' : 'This order is already finished');
    }
    await client.query("UPDATE purchase_orders SET status = 'closed', closed_at = now(), updated_at = now() WHERE id = $1", [id]);
    await audit(client, req, 'purchase_order.closed', 'purchase_order', id, { po_number: current.po_number, reason });
    return loadOrder(client, id);
  });
  res.json(po);
});

export default router;
