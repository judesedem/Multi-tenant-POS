// US-1205: personal data requests (access and deletion) from a business's
// customers, handled by the business's admins within 30 days.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { withAdmin } from '../db.js';
import { audit, badRequest, conflict, notFound, str, tx, uuid } from '../http.js';
import { sendMail } from '../mailer.js';
import { config } from '../config.js';
import { sqlHasPermission, sqlHasPermissionParams } from '../permissions.js';
import { collectPersonalData, eraseCustomer } from '../privacy.js';

const router = Router();
router.use(requirePermission('settings.manage'));

const CHANNELS = ['in_store', 'email', 'phone', 'letter', 'other'];
const COLUMNS = `r.id, r.kind, r.customer_id, r.subject_name, r.subject_contact, r.channel, r.status, r.identity_verified, r.note,
  r.received_at, r.due_at, r.completed_at, r.outcome, r.export IS NOT NULL AS has_export, r.created_at,
  cu.name AS customer_name, cu.phone AS customer_phone, cu.email AS customer_email, cu.anonymised_at,
  u.full_name AS completed_by_name`;
const FROM = `FROM data_requests r LEFT JOIN customers cu ON cu.id = r.customer_id
  LEFT JOIN memberships m ON m.id = r.completed_by LEFT JOIN users u ON u.id = m.user_id`;
const one = async (c, id) => {
  const r = (await c.query(`SELECT ${COLUMNS} ${FROM} WHERE r.id = $1`, [id])).rows[0];
  if (!r) throw notFound('Request not found');
  return r;
};

router.get('/', async (req, res) => {
  const status = ['open', 'completed', 'rejected'].includes(req.query.status) ? req.query.status : null;
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT ${COLUMNS} ${FROM} WHERE ($1::text IS NULL OR r.status = $1)
      ORDER BY r.status = 'open' DESC, CASE WHEN r.status = 'open' THEN r.due_at END, r.received_at DESC LIMIT 300`, [status])).rows));
});

router.post('/', async (req, res) => {
  const b = req.body || {};
  if (!['access', 'deletion'].includes(b.kind)) throw badRequest('Choose access or deletion');
  const channel = CHANNELS.includes(b.channel) ? b.channel : 'in_store';
  const customerId = b.customer_id ? uuid(b.customer_id, 'customer_id') : null;
  const note = str(b.note, { field: 'Note', max: 1000 });
  const row = await tx(req, async (c) => {
    let name = str(b.subject_name, { field: 'Name', max: 120 });
    let contact = str(b.subject_contact, { field: 'Contact', max: 200 });
    if (customerId) {
      const cu = (await c.query('SELECT name, phone, email, anonymised_at FROM customers WHERE id = $1', [customerId])).rows[0];
      if (!cu) throw notFound('Customer not found');
      if (cu.anonymised_at) throw conflict('This customer has already been erased');
      name = name || cu.name;
      contact = contact || cu.email || cu.phone;
    }
    if (!name) throw badRequest('Enter the name of the person making the request');
    const r = (await c.query(
      `INSERT INTO data_requests (tenant_id, kind, customer_id, subject_name, subject_contact, channel, note, identity_verified, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [b.kind, customerId, name, contact, channel, note, b.identity_verified === true, req.auth.memberId])).rows[0];
    await audit(c, req, 'data_request.received', 'data_request', r.id, { kind: b.kind, channel, customer_id: customerId });
    return one(c, r.id);
  });
  res.status(201).json(row);
});

// Link the request to a customer record and/or record that their identity was checked.
router.put('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  const b = req.body || {};
  res.json(await tx(req, async (c) => {
    const r = (await c.query('SELECT * FROM data_requests WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!r) throw notFound('Request not found');
    if (r.status !== 'open') throw conflict('This request is closed');
    const customerId = b.customer_id === undefined ? r.customer_id : b.customer_id ? uuid(b.customer_id, 'customer_id') : null;
    if (customerId && customerId !== r.customer_id
        && !(await c.query('SELECT 1 FROM customers WHERE id = $1 AND anonymised_at IS NULL', [customerId])).rowCount) {
      throw notFound('Customer not found');
    }
    const verified = b.identity_verified === undefined ? r.identity_verified : b.identity_verified === true;
    const note = b.note === undefined ? r.note : str(b.note, { field: 'Note', max: 1000 });
    await c.query('UPDATE data_requests SET customer_id = $2, identity_verified = $3, note = $4 WHERE id = $1', [id, customerId, verified, note]);
    if (verified && !r.identity_verified) await audit(c, req, 'data_request.identity_verified', 'data_request', id, {});
    return one(c, id);
  }));
});

router.post('/:id/complete', async (req, res) => {
  const id = uuid(req.params.id);
  const r = await tx(req, async (c) => {
    const row = (await c.query('SELECT * FROM data_requests WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!row) throw notFound('Request not found');
    if (row.status !== 'open') throw conflict('This request is already closed');
    if (!row.identity_verified) throw badRequest('Check the person\'s identity before completing the request');
    if (!row.customer_id) throw badRequest('Link the request to a customer record first, or reject it if we hold nothing about them');
    if (row.kind === 'access') {
      const data = await collectPersonalData(c, row.customer_id);
      const outcome = { purchases: data.purchases.length, points_entries: data.loyalty_points_history.length,
        consent_entries: data.marketing_consent_history.length, mobile_money_payments: data.mobile_money_payments.length };
      await c.query(`UPDATE data_requests SET status = 'completed', completed_at = now(), completed_by = $2, export = $3, outcome = $4
                      WHERE id = $1`, [id, req.auth.memberId, data, outcome]);
      await audit(c, req, 'data_request.completed', 'data_request', id, { kind: 'access', ...outcome });
    }
    return row;
  });
  if (r.kind === 'deletion') {
    await eraseCustomer({ tenantId: req.auth.tenantId, customerId: r.customer_id, requestId: id,
      actorName: req.auth.name, memberId: req.auth.memberId });
  }
  res.json(await tx(req, (c) => one(c, id)));
});

router.post('/:id/reject', async (req, res) => {
  const id = uuid(req.params.id);
  const reason = str(req.body?.reason, { field: 'Reason', required: true, max: 500 });
  res.json(await tx(req, async (c) => {
    const r = (await c.query(
      `UPDATE data_requests SET status = 'rejected', completed_at = now(), completed_by = $2, outcome = jsonb_build_object('reason', $3::text)
        WHERE id = $1 AND status = 'open' RETURNING id`, [id, req.auth.memberId, reason])).rows[0];
    if (!r) throw conflict('Only open requests can be rejected');
    await audit(c, req, 'data_request.rejected', 'data_request', id, { reason });
    return one(c, id);
  }));
});

// The copy of the customer's data for an access request, as a JSON file.
router.get('/:id/export', async (req, res) => {
  const id = uuid(req.params.id);
  const r = await tx(req, async (c) => {
    const row = (await c.query('SELECT kind, export, completed_at FROM data_requests WHERE id = $1', [id])).rows[0];
    if (!row?.export) throw notFound('No export for this request (they are deleted 30 days after completion)');
    await audit(c, req, 'data_request.export_downloaded', 'data_request', id, {});
    return row;
  });
  res.set('Content-Disposition', `attachment; filename="personal-data-${id.slice(0, 8)}.json"`);
  res.type('application/json').send(JSON.stringify(r.export, null, 2));
});

export default router;

/**
 * Hourly: reminds admins of open requests due within 7 days (once), and
 * deletes access-request exports 30 days after completion.
 */
export async function dataRequestHousekeeping() {
  const due = await withAdmin(async (c) => {
    await c.query("UPDATE data_requests SET export = NULL WHERE export IS NOT NULL AND completed_at < now() - interval '30 days'");
    return (await c.query(
      `UPDATE data_requests r SET reminded_at = now() FROM tenants t
        WHERE t.id = r.tenant_id AND r.status = 'open' AND r.reminded_at IS NULL AND r.due_at < now() + interval '7 days'
        RETURNING r.id, r.tenant_id, r.kind, r.due_at, t.name AS business`)).rows;
  });
  for (const r of due) {
    const to = await withAdmin(async (c) => (await c.query(
      `SELECT u.email, u.full_name FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = $3 AND m.active AND ${sqlHasPermission('m', 1)}`,
      [...sqlHasPermissionParams('settings.manage'), r.tenant_id])).rows);
    for (const p of to) {
      await sendMail({ to: p.email, subject: `A customer's ${r.kind} request is due ${r.due_at.toISOString().slice(0, 10)}`,
        text: `Hi ${p.full_name},\n\nA customer of ${r.business} asked for ${r.kind === 'access' ? 'a copy of' : 'the deletion of'} their personal data. `
          + `By law this must be done by ${r.due_at.toISOString().slice(0, 10)}.\n\nOpen ${config.appUrl}/#/privacy to complete it.\n` })
        .catch((err) => console.error('[privacy] reminder failed', err));
    }
  }
  return due.length;
}
