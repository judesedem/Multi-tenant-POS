// US-805: each person's report email schedules (Reports → Scheduled emails),
// and the public unsubscribe link in every email.
import { Router } from 'express';
import crypto from 'node:crypto';
import { requirePermission } from '../auth.js';
import { adminPool } from '../db.js';
import { audit, badRequest, int, notFound, tx, uuid } from '../http.js';
import { REPORTS, deliver, loadSchedule } from '../scheduledReports.js';

const router = Router();
router.use(requirePermission('reports.view'));

const COLUMNS = `rs.id, rs.report, rs.frequency, rs.weekday, rs.day_of_month, rs.hour, rs.format, rs.store_id, rs.active,
  rs.next_run_at, rs.last_sent_at, rs.last_error, rs.created_at, st.name AS store_name`;

function fields(b) {
  if (!REPORTS[b.report]) throw badRequest('Choose a report');
  if (!['daily', 'weekly', 'monthly'].includes(b.frequency)) throw badRequest('Choose daily, weekly or monthly');
  return {
    report: b.report,
    frequency: b.frequency,
    weekday: b.frequency === 'weekly' ? int(b.weekday ?? 1, { field: 'Day of the week', min: 1, max: 7 }) : null,
    day_of_month: b.frequency === 'monthly' ? int(b.day_of_month ?? 1, { field: 'Day of the month', min: 1, max: 28 }) : null,
    hour: int(b.hour ?? 7, { field: 'Hour', min: 0, max: 23 }),
    format: b.format === 'csv' ? 'csv' : 'pdf',
    store_id: b.store_id ? uuid(b.store_id, 'store_id') : null,
  };
}

router.get('/', async (req, res) => {
  res.json({
    reports: Object.entries(REPORTS).map(([key, r]) => ({ key, label: r.label })),
    schedules: await tx(req, async (c) => (await c.query(
      `SELECT ${COLUMNS} FROM report_schedules rs LEFT JOIN stores st ON st.id = rs.store_id
        WHERE rs.member_id = $1 ORDER BY rs.created_at`, [req.auth.memberId])).rows),
  });
});

router.post('/', async (req, res) => {
  const f = fields(req.body || {});
  const row = await tx(req, async (c) => {
    if (f.store_id && !(await c.query('SELECT 1 FROM stores WHERE id = $1', [f.store_id])).rowCount) throw notFound('Store not found');
    if ((await c.query('SELECT count(*)::int AS n FROM report_schedules WHERE member_id = $1', [req.auth.memberId])).rows[0].n >= 20) {
      throw badRequest('You can have up to 20 scheduled emails');
    }
    const r = (await c.query(
      `INSERT INTO report_schedules (tenant_id, member_id, report, frequency, weekday, day_of_month, hour, format, store_id,
                                     unsubscribe_token, next_run_at)
       SELECT current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, next_report_run($3, $4, $5, $6, t.timezone, now()) FROM tenants t
       RETURNING id`,
      [req.auth.memberId, f.report, f.frequency, f.weekday, f.day_of_month, f.hour, f.format, f.store_id,
        crypto.randomBytes(24).toString('base64url')])).rows[0];
    await audit(c, req, 'report_schedule.created', 'report_schedule', r.id, f);
    return (await c.query(`SELECT ${COLUMNS} FROM report_schedules rs LEFT JOIN stores st ON st.id = rs.store_id WHERE rs.id = $1`, [r.id])).rows[0];
  });
  res.status(201).json(row);
});

router.put('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  const f = fields(req.body || {});
  const active = req.body?.active !== false;
  res.json(await tx(req, async (c) => {
    const r = (await c.query(
      `UPDATE report_schedules rs SET report = $3, frequency = $4, weekday = $5, day_of_month = $6, hour = $7, format = $8, store_id = $9,
              active = $10, next_run_at = next_report_run($4, $5, $6, $7, t.timezone, now())
         FROM tenants t WHERE rs.id = $1 AND rs.member_id = $2 RETURNING rs.id`,
      [id, req.auth.memberId, f.report, f.frequency, f.weekday, f.day_of_month, f.hour, f.format, f.store_id, active])).rows[0];
    if (!r) throw notFound('Schedule not found');
    return (await c.query(`SELECT ${COLUMNS} FROM report_schedules rs LEFT JOIN stores st ON st.id = rs.store_id WHERE rs.id = $1`, [id])).rows[0];
  }));
});

router.delete('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = await c.query('DELETE FROM report_schedules WHERE id = $1 AND member_id = $2', [id, req.auth.memberId]);
    if (!r.rowCount) throw notFound('Schedule not found');
    await audit(c, req, 'report_schedule.deleted', 'report_schedule', id, {});
  });
  res.status(204).end();
});

// Sends the email now (for the period just ended), without changing the schedule.
router.post('/:id/send', async (req, res) => {
  const id = uuid(req.params.id);
  const own = await tx(req, async (c) => (await c.query('SELECT id FROM report_schedules WHERE id = $1 AND member_id = $2', [id, req.auth.memberId])).rows[0]);
  if (!own) throw notFound('Schedule not found');
  const r = await deliver(await loadSchedule(id));
  res.json({ sent: true, period: r.period, rows: r.rows, filename: r.attachment.filename });
});

export default router;

// ---------------------------------------------------------------- public unsubscribe

const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="/css/app.css"></head><body><main class="boot"><div class="card" style="max-width:480px">
<h1>${title}</h1><p>${body}</p><p><a href="/#/reports">Manage report emails</a></p></div></main></body></html>`;

/** GET shows the result; POST is the one-click unsubscribe used by mail apps. */
export async function unsubscribe(req, res) {
  const token = String(req.params.token || '');
  const r = /^[A-Za-z0-9_-]{20,64}$/.test(token)
    ? (await adminPool.query('UPDATE report_schedules SET active = false WHERE unsubscribe_token = $1 RETURNING report', [token])).rows[0] : null;
  if (req.method === 'POST') return res.status(r ? 200 : 404).json({ unsubscribed: Boolean(r) });
  res.status(r ? 200 : 404).type('html').send(r
    ? page('Unsubscribed', `You will no longer receive the ${REPORTS[r.report].label.toLowerCase()} email. You can turn it back on in Reports.`)
    : page('Link not recognised', 'This unsubscribe link is not valid, or the schedule was deleted.'));
}
