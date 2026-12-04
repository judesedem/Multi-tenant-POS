// US-409: table service. Floor plan, open orders per table, courses, firing
// to the kitchen, the kitchen display, and handing the bill to the till.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { audit, badRequest, conflict, int, notFound, str, tx, uuid } from '../http.js';
import { applyModifiers } from '../../public/shared/calc.js';
import { modifierGroupsSql } from './modifiers.js';

const router = Router();
const serve = requirePermission('pos.sell');
const setup = requirePermission('settings.manage');

// ---------------------------------------------------------------- tables (setup)

function tableFields(b) {
  return {
    name: str(b?.name, { field: 'Table name', required: true, max: 40 }),
    area: str(b?.area, { field: 'Area', max: 40 }),
    seats: int(b?.seats ?? 4, { field: 'Seats', min: 1, max: 100 }),
  };
}

router.post('/', setup, async (req, res) => {
  const storeId = uuid(req.body?.store_id, 'store_id');
  const f = tableFields(req.body);
  const row = await tx(req, async (c) => {
    if (!(await c.query('SELECT 1 FROM stores WHERE id = $1', [storeId])).rowCount) throw notFound('Store not found');
    if ((await c.query('SELECT 1 FROM dining_tables WHERE store_id = $1 AND lower(name) = lower($2) AND active', [storeId, f.name])).rowCount) {
      throw conflict('There is already a table with that name in this store');
    }
    const r = (await c.query(
      `INSERT INTO dining_tables (tenant_id, store_id, name, area, seats, sort_order)
       VALUES (current_tenant_id(), $1, $2, $3, $4, (SELECT coalesce(max(sort_order), 0) + 1 FROM dining_tables WHERE store_id = $1))
       RETURNING *`, [storeId, f.name, f.area, f.seats])).rows[0];
    await audit(c, req, 'table.created', 'table', r.id, f);
    return r;
  });
  res.status(201).json(row);
});

router.put('/:id', setup, async (req, res) => {
  const id = uuid(req.params.id);
  const f = tableFields(req.body);
  const row = await tx(req, async (c) => {
    const r = (await c.query('UPDATE dining_tables SET name = $1, area = $2, seats = $3 WHERE id = $4 AND active RETURNING *',
      [f.name, f.area, f.seats, id])).rows[0];
    if (!r) throw notFound('Table not found');
    return r;
  });
  res.json(row);
});

router.delete('/:id', setup, async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    if ((await c.query("SELECT 1 FROM table_orders WHERE table_id = $1 AND status = 'open'", [id])).rowCount) {
      throw conflict('This table has an open order. Pay or cancel it first.');
    }
    const r = (await c.query('UPDATE dining_tables SET active = false WHERE id = $1 AND active RETURNING name', [id])).rows[0];
    if (!r) throw notFound('Table not found');
    await audit(c, req, 'table.removed', 'table', id, { name: r.name });
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- floor

/** Tables in a store, each with its open order (if any) at a glance. */
router.get('/', async (req, res) => {
  const storeId = uuid(req.query.store_id, 'store_id');
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT t.id, t.name, t.area, t.seats, o.id AS order_id, o.guests, o.opened_at, u.full_name AS opened_by_name,
            (SELECT count(*)::int FROM table_order_items i WHERE i.order_id = o.id AND i.status <> 'void') AS items,
            (SELECT count(*)::int FROM table_order_items i WHERE i.order_id = o.id AND i.status = 'held') AS held,
            (SELECT count(*)::int FROM table_order_items i WHERE i.order_id = o.id AND i.status = 'ready') AS ready
       FROM dining_tables t
       LEFT JOIN table_orders o ON o.table_id = t.id AND o.status = 'open'
       LEFT JOIN memberships m ON m.id = o.opened_by LEFT JOIN users u ON u.id = m.user_id
      WHERE t.store_id = $1 AND t.active
      ORDER BY t.area, t.sort_order, t.name`, [storeId])).rows));
});

router.post('/:id/open', serve, async (req, res) => {
  const id = uuid(req.params.id);
  const guests = int(req.body?.guests ?? 1, { field: 'Guests', min: 1, max: 100 });
  const note = str(req.body?.note, { field: 'Note', max: 200 });
  const row = await tx(req, async (c) => {
    const t = (await c.query('SELECT * FROM dining_tables WHERE id = $1 AND active FOR UPDATE', [id])).rows[0];
    if (!t) throw notFound('Table not found');
    if ((await c.query("SELECT 1 FROM table_orders WHERE table_id = $1 AND status = 'open'", [id])).rowCount) {
      throw conflict(`${t.name} already has an open order`);
    }
    const o = (await c.query(
      `INSERT INTO table_orders (tenant_id, store_id, table_id, guests, note, opened_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5) RETURNING *`, [t.store_id, id, guests, note, req.auth.memberId])).rows[0];
    await audit(c, req, 'table_order.opened', 'table_order', o.id, { table: t.name, guests });
    return o;
  });
  res.status(201).json(row);
});

// ---------------------------------------------------------------- orders

async function loadOrder(c, id, { lock = false } = {}) {
  const o = (await c.query(
    `SELECT o.*, t.name AS table_name, t.area FROM table_orders o JOIN dining_tables t ON t.id = o.table_id
      WHERE o.id = $1 ${lock ? 'FOR UPDATE OF o' : ''}`, [id])).rows[0];
  if (!o) throw notFound('Order not found');
  o.items = (await c.query(
    `SELECT i.*, coalesce(so.price_cents, p.price_cents) AS price_cents, p.variant_name, u.full_name AS added_by_name, k.number AS ticket_number
       FROM table_order_items i JOIN products p ON p.id = i.product_id
       LEFT JOIN store_product_overrides so ON so.product_id = p.id AND so.store_id = $2
       LEFT JOIN memberships m ON m.id = i.added_by LEFT JOIN users u ON u.id = m.user_id
       LEFT JOIN kitchen_tickets k ON k.id = i.ticket_id
      WHERE i.order_id = $1 ORDER BY i.course, i.created_at`, [id, o.store_id])).rows;
  // A running total at normal prices; the till prices the bill exactly.
  o.estimate_cents = o.items.filter((i) => i.status !== 'void')
    .reduce((s, i) => s + i.qty * (i.price_cents + i.modifiers.reduce((a, m) => a + m.price_cents, 0)), 0);
  return o;
}
const requireOpen = (o) => { if (o.status !== 'open') throw conflict('This order is already closed'); };

router.get('/orders/:id', async (req, res) => {
  res.json(await tx(req, (c) => loadOrder(c, uuid(req.params.id))));
});

// Add items. They wait ("held") until their course is fired.
router.post('/orders/:id/items', serve, async (req, res) => {
  const id = uuid(req.params.id);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length || items.length > 100) throw badRequest('Add between 1 and 100 items');
  const out = await tx(req, async (c) => {
    const o = await loadOrder(c, id, { lock: true });
    requireOpen(o);
    const ids = items.map((it) => uuid(it.product_id, 'product_id'));
    const products = new Map((await c.query(
      `SELECT p.*, ${modifierGroupsSql('p')} AS modifier_groups FROM products p
        WHERE p.id = ANY($1::uuid[]) AND p.active
          AND NOT EXISTS (SELECT 1 FROM store_product_overrides so WHERE so.product_id = p.id AND so.store_id = $2 AND NOT so.available)`,
      [ids, o.store_id])).rows.map((p) => [p.id, p]));
    for (const it of items) {
      const p = products.get(it.product_id);
      if (!p) throw badRequest('A product is no longer on sale');
      const mods = applyModifiers(p, Array.isArray(it.modifier_ids) ? it.modifier_ids.map(String) : []);
      if (mods.error) throw badRequest(mods.error);
      await c.query(
        `INSERT INTO table_order_items (tenant_id, order_id, product_id, name, qty, modifier_ids, modifiers, note, course, added_by)
         VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, p.id, p.variant_name ? `${p.name} (${p.variant_name})` : p.name, int(it.qty ?? 1, { field: 'Quantity', min: 1, max: 1000 }),
          JSON.stringify(mods.chosen.map((m) => m.id)), JSON.stringify(mods.chosen.map(({ group, name, price_cents }) => ({ group, name, price_cents }))),
          str(it.note, { field: 'Note', max: 200 }), int(it.course ?? 1, { field: 'Course', min: 1, max: 9 }), req.auth.memberId]);
    }
    return loadOrder(c, id);
  });
  res.status(201).json(out);
});

// Change or remove an item. Held items change freely; anything the kitchen
// has seen is voided with a reason instead, so the kitchen and audit log know.
router.put('/orders/:id/items/:itemId', serve, async (req, res) => {
  const id = uuid(req.params.id);
  const itemId = uuid(req.params.itemId);
  const out = await tx(req, async (c) => {
    const o = await loadOrder(c, id, { lock: true });
    requireOpen(o);
    const item = o.items.find((i) => i.id === itemId);
    if (!item) throw notFound('Item not found');
    if (req.body?.remove) {
      if (item.status === 'held') {
        await c.query('DELETE FROM table_order_items WHERE id = $1', [itemId]);
      } else if (item.status !== 'void') {
        const reason = str(req.body.reason, { field: 'Reason', required: true, max: 200 });
        await c.query("UPDATE table_order_items SET status = 'void', void_reason = $2 WHERE id = $1", [itemId, reason]);
        await audit(c, req, 'table_order.item_voided', 'table_order', id, { item: item.name, qty: item.qty, reason, was: item.status });
      }
    } else {
      if (item.status !== 'held') throw conflict('This item has gone to the kitchen; remove it and add it again instead');
      await c.query('UPDATE table_order_items SET qty = $2, note = $3, course = $4 WHERE id = $1', [itemId,
        int(req.body?.qty ?? item.qty, { field: 'Quantity', min: 1, max: 1000 }),
        str(req.body?.note ?? item.note, { field: 'Note', max: 200 }),
        int(req.body?.course ?? item.course, { field: 'Course', min: 1, max: 9 })]);
    }
    return loadOrder(c, id);
  });
  res.json(out);
});

// Fire: send held items to the kitchen, one ticket per course. With a course
// number, only that course goes ("fire mains"); otherwise every held item.
router.post('/orders/:id/fire', serve, async (req, res) => {
  const id = uuid(req.params.id);
  const course = req.body?.course == null ? null : int(req.body.course, { field: 'Course', min: 1, max: 9 });
  const out = await tx(req, async (c) => {
    const o = await loadOrder(c, id, { lock: true });
    requireOpen(o);
    const held = o.items.filter((i) => i.status === 'held' && (course == null || i.course === course));
    if (!held.length) throw conflict(course ? `Nothing in course ${course} is waiting to be sent` : 'Nothing is waiting to be sent');
    const tickets = [];
    for (const n of [...new Set(held.map((i) => i.course))].sort()) {
      const { ticket_seq: number } = (await c.query('UPDATE tenants SET ticket_seq = ticket_seq % 999 + 1 RETURNING ticket_seq')).rows[0];
      const t = (await c.query(
        `INSERT INTO kitchen_tickets (tenant_id, store_id, order_id, number, course, fired_by)
         VALUES (current_tenant_id(), $1, $2, $3, $4, $5) RETURNING id, number, course`,
        [o.store_id, id, number, n, req.auth.memberId])).rows[0];
      await c.query("UPDATE table_order_items SET status = 'fired', ticket_id = $1 WHERE id = ANY($2::uuid[])",
        [t.id, held.filter((i) => i.course === n).map((i) => i.id)]);
      tickets.push(t);
    }
    await audit(c, req, 'table_order.fired', 'table_order', id, { table: o.table_name, tickets: tickets.map((t) => t.number) });
    return { ...(await loadOrder(c, id)), tickets };
  });
  res.json(out);
});

router.post('/orders/:id/move', serve, async (req, res) => {
  const id = uuid(req.params.id);
  const tableId = uuid(req.body?.table_id, 'table_id');
  const out = await tx(req, async (c) => {
    const o = await loadOrder(c, id, { lock: true });
    requireOpen(o);
    const t = (await c.query('SELECT * FROM dining_tables WHERE id = $1 AND active AND store_id = $2 FOR UPDATE', [tableId, o.store_id])).rows[0];
    if (!t) throw notFound('Table not found in this store');
    if ((await c.query("SELECT 1 FROM table_orders WHERE table_id = $1 AND status = 'open'", [tableId])).rowCount) {
      throw conflict(`${t.name} already has an open order`);
    }
    await c.query('UPDATE table_orders SET table_id = $2 WHERE id = $1', [id, tableId]);
    await audit(c, req, 'table_order.moved', 'table_order', id, { from: o.table_name, to: t.name });
    return loadOrder(c, id);
  });
  res.json(out);
});

// Cancel an order nobody will pay for. Anything already cooked needs a reason.
router.post('/orders/:id/cancel', serve, async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const o = await loadOrder(c, id, { lock: true });
    requireOpen(o);
    const sent = o.items.filter((i) => ['fired', 'ready', 'served'].includes(i.status));
    const reason = str(req.body?.reason, { field: 'Reason', max: 200 });
    if (sent.length && !reason) throw badRequest('Some items have gone to the kitchen: give a reason for cancelling');
    await c.query("UPDATE table_orders SET status = 'cancelled', closed_at = now(), note = CASE WHEN $2 = '' THEN note ELSE $2 END WHERE id = $1",
      [id, reason]);
    await c.query("UPDATE kitchen_tickets SET status = 'done', done_at = now() WHERE order_id = $1 AND status = 'new'", [id]);
    await audit(c, req, 'table_order.cancelled', 'table_order', id, { table: o.table_name, reason, items_sent: sent.length });
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- kitchen display

router.get('/kitchen', async (req, res) => {
  const storeId = uuid(req.query.store_id, 'store_id');
  res.json(await tx(req, async (c) => {
    const tickets = (await c.query(
      `(SELECT k.*, t.name AS table_name, o.guests, u.full_name AS fired_by_name
          FROM kitchen_tickets k JOIN table_orders o ON o.id = k.order_id JOIN dining_tables t ON t.id = o.table_id
          LEFT JOIN memberships m ON m.id = k.fired_by LEFT JOIN users u ON u.id = m.user_id
         WHERE k.store_id = $1 AND k.status = 'new' ORDER BY k.fired_at)
       UNION ALL
       (SELECT k.*, t.name AS table_name, o.guests, u.full_name AS fired_by_name
          FROM kitchen_tickets k JOIN table_orders o ON o.id = k.order_id JOIN dining_tables t ON t.id = o.table_id
          LEFT JOIN memberships m ON m.id = k.fired_by LEFT JOIN users u ON u.id = m.user_id
         WHERE k.store_id = $1 AND k.status = 'done' ORDER BY k.done_at DESC LIMIT 8)`, [storeId])).rows;
    const items = (await c.query(
      'SELECT ticket_id, name, qty, modifiers, note, status FROM table_order_items WHERE ticket_id = ANY($1::uuid[]) ORDER BY created_at',
      [tickets.map((t) => t.id)])).rows;
    return tickets.map((t) => ({ ...t, items: items.filter((i) => i.ticket_id === t.id) }));
  }));
});

// Bump: the ticket is cooked and its items are ready to take to the table.
router.post('/kitchen/:id/done', serve, async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = await c.query("UPDATE kitchen_tickets SET status = 'done', done_at = now() WHERE id = $1 AND status = 'new'", [id]);
    if (!r.rowCount) throw conflict('That ticket is already done');
    await c.query("UPDATE table_order_items SET status = 'ready' WHERE ticket_id = $1 AND status = 'fired'", [id]);
  });
  res.status(204).end();
});

// Recall a ticket bumped by mistake.
router.post('/kitchen/:id/recall', serve, async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = await c.query("UPDATE kitchen_tickets SET status = 'new', done_at = NULL WHERE id = $1 AND status = 'done'", [id]);
    if (!r.rowCount) throw conflict('That ticket is not done');
    await c.query("UPDATE table_order_items SET status = 'fired' WHERE ticket_id = $1 AND status = 'ready'", [id]);
  });
  res.status(204).end();
});

// Waiter has taken the ready items to the table.
router.post('/orders/:id/served', serve, async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, async (c) => {
    await c.query("UPDATE table_order_items SET status = 'served' WHERE order_id = $1 AND status = 'ready'", [id]);
    return loadOrder(c, id);
  }));
});

export default router;
