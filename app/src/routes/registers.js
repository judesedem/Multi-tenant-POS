// US-904: register heartbeats, the register status page, and alerts when a
// register in use stops reporting in.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { withAdmin } from '../db.js';
import { audit, badRequest, int, notFound, str, tx, uuid } from '../http.js';
import { sendMail } from '../mailer.js';
import { config } from '../config.js';
import { sqlHasPermission, sqlHasPermissionParams } from '../permissions.js';

const router = Router();
const ONLINE_SECONDS = 150; // a till beats every minute; two missed beats count as quiet
// F11: a till clock further than this from the server's is flagged (sale times come from it offline).
export const CLOCK_DRIFT_LIMIT_MS = 2 * 60_000;
// F12: sales waiting on a till that is reporting in for longer than this mean its sync is stuck.
export const STALE_QUEUE_MINUTES = 60;

/** POST /api/registers/:id/heartbeat (mounted with background authentication). */
export async function heartbeat(req, res) {
  if (!req.auth.permissions.includes('pos.sell')) return res.status(403).json({ error: 'You do not have permission to do that' });
  const id = uuid(req.params.id);
  const queued = int(req.body?.queued_sales ?? 0, { field: 'Queued sales', min: 0, max: 100000 });
  const version = str(req.body?.app_version, { field: 'Version', max: 40 });
  // F11: how far the till's clock is from the server's (positive: the till is behind).
  const clientTime = req.body?.client_time ? new Date(req.body.client_time) : null;
  const offset = clientTime && !Number.isNaN(clientTime.getTime())
    ? Math.max(-2_000_000_000, Math.min(2_000_000_000, Date.now() - clientTime.getTime())) : null;
  // US-301: the browser the till runs in names itself.
  const device = str(req.body?.device_id, { field: 'Device ID', max: 64 });
  await tx(req, async (c) => {
    const r = (await c.query(
      `UPDATE registers r SET last_seen_at = now(), last_seen_by = $2, queued_sales = $3, app_version = $4,
              clock_offset_ms = coalesce($5, r.clock_offset_ms), clock_checked_at = CASE WHEN $5::int IS NULL THEN r.clock_checked_at ELSE now() END,
              -- F12: since when sales have been waiting on this till.
              queued_since = CASE WHEN $3 = 0 THEN NULL ELSE coalesce(r.queued_since, now()) END,
              queue_alerted_at = CASE WHEN $3 = 0 THEN NULL ELSE r.queue_alerted_at END,
              device_id = CASE WHEN $6 = '' THEN r.device_id ELSE $6 END,
              device_changed_at = CASE WHEN $6 <> '' AND r.device_id <> '' AND r.device_id <> $6 THEN now() ELSE r.device_changed_at END
        FROM registers old WHERE r.id = $1 AND r.active AND old.id = r.id
        RETURNING r.name, r.silence_alerted_at AS alerted, old.queue_alerted_at AS queue_was_alerted, old.device_id AS old_device`,
      [id, req.auth.memberId, queued, version, offset, device])).rows[0];
    if (!r) throw notFound('Register not found');
    if (device && r.old_device && r.old_device !== device) {
      await audit(c, req, 'register.device_changed', 'register', id, { register: r.name, from: r.old_device, to: device });
    }
    if (r.queue_was_alerted && queued === 0) {
      await audit(c, req, 'register.queue_cleared', 'register', id, { register: r.name });
    }
    if (r.alerted) {
      await c.query('UPDATE registers SET silence_alerted_at = NULL WHERE id = $1', [id]);
      await audit(c, req, 'register.back_online', 'register', id, { register: r.name, queued_sales: queued });
    }
  });
  res.status(204).end();
}

// US-1005: the hardware helper's report from a till: helper version and connected devices.
const KINDS = ['printer', 'drawer', 'display', 'scanner'];
router.post('/:id/hardware', requirePermission('pos.sell'), async (req, res) => {
  const id = uuid(req.params.id);
  const b = req.body || {};
  if (b.devices !== undefined && !Array.isArray(b.devices)) throw badRequest('devices must be a list');
  const devices = (b.devices || []).slice(0, 20).map((d) => ({
    id: String(d?.id || '').slice(0, 120),
    kind: KINDS.includes(d?.kind) ? d.kind : 'printer',
    name: String(d?.name || '').slice(0, 120),
    model: String(d?.model || '').slice(0, 160),
    connection: String(d?.connection || '').slice(0, 40),
    supported: Boolean(d?.supported),
  }));
  const report = { helper_version: b.helper_version ? String(b.helper_version).slice(0, 20) : null, devices };
  await tx(req, async (c) => {
    const r = (await c.query('UPDATE registers SET hardware = $2, hardware_reported_at = now() WHERE id = $1 AND active RETURNING id', [id, report])).rows[0];
    if (!r) throw notFound('Register not found');
  });
  res.json(report);
});

// The register status page: every till, when it last reported, open shift, offline sales waiting.
router.get('/status', requirePermission('reports.view'), async (req, res) => {
  res.json(await tx(req, async (c) => {
    const { register_silence_minutes: minutes } = (await c.query('SELECT register_silence_minutes FROM tenants')).rows[0];
    const rows = (await c.query(
      `SELECT r.id, r.name, r.device_id, r.device_changed_at, st.name AS store_name, r.last_seen_at, r.queued_sales, r.app_version, r.silence_alerted_at, r.hardware, r.hardware_reported_at,
              r.clock_offset_ms, r.clock_checked_at, r.queued_since,
              (r.queued_since < now() - make_interval(mins => $1)) AS queue_stuck,
              extract(epoch FROM now() - r.last_seen_at)::int AS silent_seconds, u.full_name AS last_seen_by_name,
              sh.id AS shift_id, sh.opened_at AS shift_opened_at, ou.full_name AS shift_opened_by
         FROM registers r JOIN stores st ON st.id = r.store_id
         LEFT JOIN memberships m ON m.id = r.last_seen_by LEFT JOIN users u ON u.id = m.user_id
         LEFT JOIN shifts sh ON sh.register_id = r.id AND sh.closed_at IS NULL
         LEFT JOIN memberships om ON om.id = sh.opened_by LEFT JOIN users ou ON ou.id = om.user_id
        WHERE r.active ORDER BY st.name, r.name`, [STALE_QUEUE_MINUTES])).rows;
    return {
      silence_minutes: minutes,
      clock_drift_limit_ms: CLOCK_DRIFT_LIMIT_MS,
      registers: rows.map((r) => ({
        ...r,
        clock_drift: r.clock_offset_ms != null && Math.abs(r.clock_offset_ms) > CLOCK_DRIFT_LIMIT_MS,
        status: r.last_seen_at == null ? 'never'
          : r.silent_seconds <= ONLINE_SECONDS ? 'online'
            : r.silent_seconds > minutes * 60 ? (r.shift_id ? 'silent' : 'off') : 'quiet',
      })),
    };
  }));
});

router.put('/silence', requirePermission('settings.manage'), async (req, res) => {
  const minutes = int(req.body?.minutes, { field: 'Minutes', min: 5, max: 1440 });
  await tx(req, async (c) => {
    await c.query('UPDATE tenants SET register_silence_minutes = $1', [minutes]);
    await audit(c, req, 'settings.register_silence_changed', 'tenant', req.auth.tenantId, { minutes });
  });
  res.json({ silence_minutes: minutes });
});

export default router;

/**
 * Finds registers with an open shift that have not reported in for longer
 * than their business allows and emails the people who manage settings, once
 * per silence. Runs for every active business; returns the alerts sent.
 */
/**
 * F12: a till still reporting in, with offline sales waiting for over an hour.
 * Those sales exist only on that device until they sync. Managers are emailed
 * once; the alert resets when the queue empties. (A till that stopped
 * reporting is handled by checkSilentRegisters.)
 */
export async function checkStuckQueues() {
  const stuck = await withAdmin(async (c) => (await c.query(
    `UPDATE registers r SET queue_alerted_at = now()
       FROM tenants t, stores st
      WHERE t.id = r.tenant_id AND st.id = r.store_id AND t.status = 'active' AND r.active
        AND r.queued_sales > 0 AND r.queue_alerted_at IS NULL
        AND r.queued_since < now() - make_interval(mins => $1)
        AND r.last_seen_at > now() - interval '10 minutes'
      RETURNING r.id, r.tenant_id, r.name, r.queued_sales, r.queued_since, st.name AS store_name, t.name AS business`,
    [STALE_QUEUE_MINUTES])).rows);
  for (const r of stuck) {
    const recipients = await withAdmin(async (c) => (await c.query(
      `SELECT u.email, u.full_name FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = $3 AND m.active AND ${sqlHasPermission('m', 1)}`,
      [...sqlHasPermissionParams('settings.manage'), r.tenant_id])).rows);
    await withAdmin((c) => c.query(
      `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details)
       VALUES ($1, 'System', 'register.queue_stuck', 'register', $2, $3)`,
      [r.tenant_id, String(r.id), { register: r.name, store: r.store_name, queued_sales: r.queued_sales, since: r.queued_since }]));
    for (const to of recipients) {
      await sendMail({
        to: to.email,
        subject: `${r.queued_sales} offline sale${r.queued_sales === 1 ? '' : 's'} not syncing from ${r.name} at ${r.store_name}`,
        text: `Hi ${to.full_name},\n\n${r.name} at ${r.store_name} (${r.business}) is online, but ${r.queued_sales} sale${r.queued_sales === 1 ? ' has' : 's have'} `
          + `been waiting on it since ${new Date(r.queued_since).toISOString().replace('T', ' ').slice(0, 16)} UTC. `
          + `Until they sync, they exist only on that device: please don't clear its browser data or swap the device.\n\n`
          + `On the till, open Settings → This device to see what is waiting and any sales the server refused.\n\n`
          + `Register status: ${config.appUrl}/#/registers`,
      }).catch((err) => console.error('[registers] queue alert email failed:', err.message));
    }
  }
  return stuck.length;
}

export async function checkSilentRegisters() {
  const silent = await withAdmin(async (c) => (await c.query(
    `UPDATE registers r SET silence_alerted_at = now()
       FROM tenants t, stores st, shifts sh
      WHERE t.id = r.tenant_id AND st.id = r.store_id AND sh.register_id = r.id AND sh.closed_at IS NULL
        AND t.status = 'active' AND r.active AND r.silence_alerted_at IS NULL
        AND coalesce(r.last_seen_at, sh.opened_at) < now() - make_interval(mins => t.register_silence_minutes)
      RETURNING r.id, r.tenant_id, r.name, r.last_seen_at, r.queued_sales, st.name AS store_name, t.name AS business,
                t.register_silence_minutes AS minutes`)).rows);
  for (const r of silent) {
    const recipients = await withAdmin(async (c) => (await c.query(
      `SELECT u.email, u.full_name FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = $3 AND m.active AND ${sqlHasPermission('m', 1)}`,
      [...sqlHasPermissionParams('settings.manage'), r.tenant_id])).rows);
    await withAdmin((c) => c.query(
      `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details)
       VALUES ($1, 'System', 'register.silent', 'register', $2, $3)`,
      [r.tenant_id, String(r.id), { register: r.name, store: r.store_name, last_seen_at: r.last_seen_at, minutes: r.minutes }]));
    for (const to of recipients) {
      await sendMail({
        to: to.email,
        subject: `${r.name} at ${r.store_name} has not been in touch for ${r.minutes}+ minutes`,
        text: `Hi ${to.full_name},\n\n${r.name} at ${r.store_name} (${r.business}) has an open shift but has not reported in `
          + `${r.last_seen_at ? `since ${new Date(r.last_seen_at).toISOString().replace('T', ' ').slice(0, 16)} UTC` : 'since the shift opened'}.\n`
          + `It may be offline, switched off, or have lost power. Sales made offline are kept on the device and sync when it reconnects`
          + `${r.queued_sales ? ` (${r.queued_sales} were waiting at its last check-in)` : ''}.\n\n`
          + `Register status: ${config.appUrl}/#/registers`,
      }).catch((err) => console.error('[registers] alert email failed:', err.message));
    }
  }
  return silent.length;
}
