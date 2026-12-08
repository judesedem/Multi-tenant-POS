import { Router } from 'express';
import { requirePermission, resolveApproval } from '../auth.js';
import { HttpError, audit, badRequest, conflict, int, notFound, str, tx, uuid } from '../http.js';

const router = Router();

/**
 * Drawer summary (US-505): opening float + net cash taken - cash refunded
 * - paid-outs - cash drops + pay-ins = expected cash in the drawer.
 */
export async function shiftSummary(client, shiftId) {
  const shift = (await client.query(
    `SELECT s.*, r.name AS register_name, st.name AS store_name,
            uo.full_name AS opened_by_name, uc.full_name AS closed_by_name
       FROM shifts s
       JOIN registers r ON r.id = s.register_id
       JOIN stores st ON st.id = r.store_id
       JOIN memberships mo ON mo.id = s.opened_by JOIN users uo ON uo.id = mo.user_id
       LEFT JOIN memberships mc ON mc.id = s.closed_by LEFT JOIN users uc ON uc.id = mc.user_id
      WHERE s.id = $1`, [shiftId])).rows[0];
  if (!shift) throw notFound('Shift not found');
  const tenders = (await client.query(
    `SELECT p.method, sum(p.amount_cents - p.change_cents)::int AS net_cents, count(DISTINCT p.sale_id)::int AS count
       FROM payments p JOIN sales s ON s.id = p.sale_id
      WHERE s.shift_id = $1 GROUP BY p.method ORDER BY p.method`, [shiftId])).rows;
  const sales = (await client.query(
    `SELECT count(*) FILTER (WHERE kind = 'sale')::int AS sales_count,
            coalesce(sum(total_cents) FILTER (WHERE kind = 'sale'), 0)::int AS sales_cents,
            count(*) FILTER (WHERE kind = 'refund')::int AS refunds_count,
            coalesce(sum(total_cents) FILTER (WHERE kind = 'refund'), 0)::int AS refunds_cents
       FROM sales WHERE shift_id = $1`, [shiftId])).rows[0];
  const movements = (await client.query(
    `SELECT cm.*, u.full_name AS created_by_name FROM cash_movements cm
       JOIN memberships m ON m.id = cm.created_by JOIN users u ON u.id = m.user_id
      WHERE cm.shift_id = $1 ORDER BY cm.created_at`, [shiftId])).rows;
  const cashNet = tenders.find((t) => t.method === 'cash')?.net_cents || 0;
  // F8: offline sales that synced after the shift was closed. Their cash was in
  // the drawer when it was counted, but not in the expected figure fixed at close.
  const late = shift.closed_at ? (await client.query(
    `SELECT count(DISTINCT s.id)::int AS count,
            coalesce(sum(p.amount_cents - p.change_cents) FILTER (WHERE p.method = 'cash'), 0)::int AS cash_cents
       FROM sales s LEFT JOIN payments p ON p.sale_id = s.id
      WHERE s.shift_id = $1 AND s.offline AND s.created_at > $2`, [shiftId, shift.closed_at])).rows[0] : { count: 0, cash_cents: 0 };
  const out = movements.filter((m) => m.type !== 'pay_in').reduce((s, m) => s + m.amount_cents, 0);
  const inn = movements.filter((m) => m.type === 'pay_in').reduce((s, m) => s + m.amount_cents, 0);
  const expected = shift.opening_float_cents + cashNet - out + inn;
  return {
    ...shift,
    tenders,
    ...sales,
    movements,
    cash_sales_net_cents: cashNet,
    expected_cash_cents: shift.closed_at ? shift.expected_cash_cents : expected,
    variance_cents: shift.closed_at ? shift.counted_cash_cents - shift.expected_cash_cents : null,
    late_offline_sales_count: late.count,
    late_offline_cash_cents: late.cash_cents,
    // The variance once late offline cash is counted as expected.
    variance_with_late_cents: shift.closed_at ? shift.counted_cash_cents - shift.expected_cash_cents - late.cash_cents : null,
  };
}

router.get('/current', async (req, res) => {
  const registerId = uuid(req.query.register_id, 'register_id');
  const out = await tx(req, async (client) => {
    const s = (await client.query('SELECT id FROM shifts WHERE register_id = $1 AND closed_at IS NULL', [registerId])).rows[0];
    return s ? shiftSummary(client, s.id) : null;
  });
  res.json(out);
});

router.get('/', requirePermission('sales.view'), async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT s.id, s.opened_at, s.closed_at, s.opening_float_cents, s.expected_cash_cents, s.counted_cash_cents,
            (s.counted_cash_cents - s.expected_cash_cents) AS variance_cents,
            r.name AS register_name, st.name AS store_name, u.full_name AS opened_by_name
       FROM shifts s JOIN registers r ON r.id = s.register_id JOIN stores st ON st.id = r.store_id
       JOIN memberships m ON m.id = s.opened_by JOIN users u ON u.id = m.user_id
      ORDER BY s.opened_at DESC LIMIT 200`)).rows));
});

router.get('/:id', requirePermission('sales.view'), async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, (c) => shiftSummary(c, id)));
});

// US-504: open a shift with a counted float.
router.post('/open', requirePermission('shift.operate'), async (req, res) => {
  const registerId = uuid(req.body?.register_id, 'register_id');
  const float = int(req.body?.opening_float_cents, { field: 'Opening float', min: 0, max: 100_000_000 });
  const out = await tx(req, async (client) => {
    if (!(await client.query('SELECT 1 FROM registers WHERE id = $1 AND active', [registerId])).rowCount) {
      throw notFound('Register not found');
    }
    const row = (await client.query(
      `INSERT INTO shifts (tenant_id, register_id, opened_by, opening_float_cents)
       VALUES (current_tenant_id(), $1, $2, $3) RETURNING id`, [registerId, req.auth.memberId, float],
    ).catch((err) => {
      if (err.code === '23505') throw conflict('This register already has an open shift');
      throw err;
    })).rows[0];
    await audit(client, req, 'shift.opened', 'shift', row.id, { opening_float_cents: float });
    return shiftSummary(client, row.id);
  });
  res.status(201).json(out);
});

// US-506: paid-outs, cash drops and pay-ins; paid-outs need approval.
router.post('/:id/movements', requirePermission('shift.operate'), async (req, res) => {
  const id = uuid(req.params.id);
  const type = String(req.body?.type || '');
  if (!['paid_out', 'cash_drop', 'pay_in'].includes(type)) throw badRequest('Unknown cash movement type');
  const amount = int(req.body?.amount_cents, { field: 'Amount', min: 1, max: 100_000_000 });
  const reason = str(req.body?.reason, { field: 'Reason', required: true, max: 200 });
  const out = await tx(req, async (client) => {
    const shift = (await client.query('SELECT * FROM shifts WHERE id = $1', [id])).rows[0];
    if (!shift) throw notFound('Shift not found');
    if (shift.closed_at) throw conflict('This shift is already closed');
    const approvedBy = type === 'paid_out'
      ? await resolveApproval(client, req, req.body?.approval_pin, 'pay cash out of the drawer')
      : null;
    const row = (await client.query(
      `INSERT INTO cash_movements (tenant_id, shift_id, type, amount_cents, reason, created_by, approved_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6) RETURNING id`,
      [id, type, amount, reason, req.auth.memberId, approvedBy])).rows[0];
    await audit(client, req, `cash.${type}`, 'shift', id, { amount_cents: amount, reason, approved_by: approvedBy, movement_id: row.id });
    return shiftSummary(client, id);
  });
  res.status(201).json(out);
});

router.post('/:id/close', requirePermission('shift.operate'), async (req, res) => {
  const id = uuid(req.params.id);
  const counted = int(req.body?.counted_cash_cents, { field: 'Counted cash', min: 0, max: 1_000_000_000 });
  const notes = str(req.body?.notes, { field: 'Notes', max: 500 });
  const out = await tx(req, async (client) => {
    const summary = await shiftSummary(client, id);
    if (summary.closed_at) throw conflict('This shift is already closed');
    // US-504: not while a sale is in progress: a payment still waiting on a card
    // reader or a phone, or baskets on hold that nobody has said to discard.
    const waiting = (await client.query(
      `SELECT (SELECT count(*) FROM card_payment_intents WHERE register_id = $1 AND sale_id IS NULL AND status = 'processing'
                  AND created_at > now() - interval '10 minutes')
            + (SELECT count(*) FROM momo_requests WHERE register_id = $1 AND sale_id IS NULL AND status = 'pending'
                  AND created_at > now() - interval '10 minutes') AS n`, [summary.register_id])).rows[0].n;
    if (Number(waiting)) throw conflict('A payment is still in progress on this register. Finish or cancel it first.');
    const held = (await client.query('SELECT count(*)::int AS n FROM held_baskets WHERE register_id = $1', [summary.register_id])).rows[0].n;
    if (held && req.body?.discard_held !== true) {
      throw new HttpError(409, `${held} basket${held === 1 ? ' is' : 's are'} on hold on this register. Finish or discard ${held === 1 ? 'it' : 'them'} before closing.`,
        { held_baskets: held });
    }
    await client.query(
      `UPDATE shifts SET closed_at = now(), closed_by = $1, expected_cash_cents = $2, counted_cash_cents = $3, notes = $4
        WHERE id = $5`, [req.auth.memberId, summary.expected_cash_cents, counted, notes, id]);
    // Only reached with baskets on hold when the person chose to discard them.
    await client.query('DELETE FROM held_baskets WHERE register_id = $1', [summary.register_id]);
    await audit(client, req, 'shift.closed', 'shift', id, {
      expected_cash_cents: summary.expected_cash_cents, counted_cash_cents: counted,
      variance_cents: counted - summary.expected_cash_cents,
      discarded_held_baskets: held || undefined,
    });
    return shiftSummary(client, id);
  });
  res.json(out);
});

export default router;
