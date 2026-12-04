// US-705: email and SMS campaigns to customer segments (Customers → Campaigns),
// and the public opt-out link in every campaign message.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { withAdmin } from '../db.js';
import { audit, badRequest, conflict, notFound, str, tx, uuid } from '../http.js';
import { campaignStats, compose, deliverCampaigns, describeSegment, parseSegment, previewSegment, queueCampaign } from '../campaigns.js';
import { smsParts } from '../sms.js';

const router = Router();
router.use(requirePermission('customers.manage'));

function fields(b) {
  const channel = b.channel === 'sms' ? 'sms' : 'email';
  const body = str(b.body, { field: 'Message', required: true, max: channel === 'sms' ? 459 : 5000 });
  const subject = channel === 'email' ? str(b.subject, { field: 'Subject', required: true, max: 150 }) : '';
  const segment = parseSegment(b.segment || {});
  if (segment.store_id) segment.store_id = uuid(segment.store_id, 'store_id');
  return { name: str(b.name, { field: 'Name', required: true, max: 80 }), channel, subject, body, segment };
}

async function withStats(c, row) {
  return { ...row, segment_text: describeSegment(row.segment), sms_parts: row.channel === 'sms' ? smsParts(`${row.body}\nOpt out: https://x.co/aaaaaaaaaaaaaaaaaaaaaaaa`) : null,
    stats: await campaignStats(c, row.id, row.sent_at) };
}

const COLUMNS = `ca.*, u.full_name AS created_by_name`;
const FROM = 'campaigns ca LEFT JOIN memberships m ON m.id = ca.created_by LEFT JOIN users u ON u.id = m.user_id';

router.get('/', async (req, res) => {
  res.json(await tx(req, async (c) => {
    const rows = (await c.query(`SELECT ${COLUMNS} FROM ${FROM} ORDER BY ca.created_at DESC LIMIT 100`)).rows;
    return Promise.all(rows.map((r) => withStats(c, r)));
  }));
});

// Who a segment reaches, before anything is saved or sent.
router.post('/preview', async (req, res) => {
  const channel = req.body?.channel === 'sms' ? 'sms' : 'email';
  const seg = parseSegment(req.body?.segment || {});
  res.json(await tx(req, async (c) => ({ ...(await previewSegment(c, seg, channel)), segment_text: describeSegment(seg) })));
});

router.get('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  res.json(await tx(req, async (c) => {
    const row = (await c.query(`SELECT ${COLUMNS} FROM ${FROM} WHERE ca.id = $1`, [id])).rows[0];
    if (!row) throw notFound('Campaign not found');
    const out = await withStats(c, row);
    out.preview = row.status === 'draft' ? await previewSegment(c, row.segment, row.channel) : null;
    out.messages = (await c.query(
      `SELECT m.id, m.address, m.status, m.error, m.sent_at, m.delivered_at, m.unsubscribed_at, cu.name
         FROM campaign_messages m LEFT JOIN customers cu ON cu.id = m.customer_id
        WHERE m.campaign_id = $1 ORDER BY m.id LIMIT 500`, [id])).rows;
    const tenant = (await c.query('SELECT name FROM tenants')).rows[0];
    out.example = compose(row, { name: 'Ama Mensah', points: 120, business: tenant.name, token: 'example' });
    return out;
  }));
});

router.post('/', async (req, res) => {
  const f = fields(req.body || {});
  const row = await tx(req, async (c) => {
    const r = (await c.query(
      `INSERT INTO campaigns (tenant_id, name, channel, subject, body, segment, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6) RETURNING *`,
      [f.name, f.channel, f.subject, f.body, f.segment, req.auth.memberId])).rows[0];
    await audit(c, req, 'campaign.created', 'campaign', r.id, { name: f.name, channel: f.channel });
    return withStats(c, r);
  });
  res.status(201).json(row);
});

router.put('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  const f = fields(req.body || {});
  res.json(await tx(req, async (c) => {
    const r = (await c.query(
      `UPDATE campaigns SET name = $2, channel = $3, subject = $4, body = $5, segment = $6, updated_at = now()
        WHERE id = $1 AND status = 'draft' RETURNING *`, [id, f.name, f.channel, f.subject, f.body, f.segment])).rows[0];
    if (!r) throw conflict('Only a draft campaign can be changed');
    return withStats(c, r);
  }));
});

router.delete('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = await c.query("DELETE FROM campaigns WHERE id = $1 AND status = 'draft'", [id]);
    if (!r.rowCount) throw conflict('Only a draft campaign can be deleted');
    await audit(c, req, 'campaign.deleted', 'campaign', id, {});
  });
  res.status(204).end();
});

// Send now or at a set time: the recipients are fixed now (consenting and
// reachable); consent is checked again as each message goes out.
router.post('/:id/send', async (req, res) => {
  const id = uuid(req.params.id);
  let sendAt = null;
  if (req.body?.send_at) {
    sendAt = new Date(req.body.send_at);
    if (Number.isNaN(sendAt.getTime()) || sendAt <= new Date() || sendAt - Date.now() > 30 * 86_400_000) {
      throw badRequest('Choose a time in the next 30 days');
    }
  }
  const out = await tx(req, async (c) => {
    const ca = (await c.query('SELECT * FROM campaigns WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!ca) throw notFound('Campaign not found');
    if (ca.status !== 'draft') throw conflict('This campaign has already been sent');
    const n = await queueCampaign(c, ca);
    if (!n) throw badRequest('No one in this segment has agreed to receive marketing. Nothing was sent.');
    await c.query(`UPDATE campaigns SET status = $3, sent_by = $2, sent_at = coalesce($4, now()) WHERE id = $1`,
      [id, req.auth.memberId, sendAt ? 'scheduled' : 'sending', sendAt]);
    await audit(c, req, sendAt ? 'campaign.scheduled' : 'campaign.sent', 'campaign', id,
      { recipients: n, channel: ca.channel, segment: describeSegment(ca.segment), send_at: sendAt });
    return { recipients: n, status: sendAt ? 'scheduled' : 'sending', send_at: sendAt };
  });
  // Start delivering straight away; the background job picks up anything left.
  if (!sendAt) deliverCampaigns().catch((err) => console.error('[campaigns] delivery failed', err));
  res.json(out);
});

// Stops a scheduled campaign, or one still sending: messages not yet sent are skipped.
router.post('/:id/cancel', async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = await c.query("UPDATE campaigns SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status IN ('scheduled', 'sending')", [id]);
    if (!r.rowCount) throw conflict('Only a scheduled campaign, or one still sending, can be stopped');
    await c.query("UPDATE campaign_messages SET status = 'skipped', error = 'Campaign cancelled' WHERE campaign_id = $1 AND status = 'queued'", [id]);
    await audit(c, req, 'campaign.cancelled', 'campaign', id, {});
  });
  res.status(204).end();
});

export default router;

// ---------------------------------------------------------------- public opt-out

const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="/css/app.css"></head><body><main class="boot"><div class="card" style="max-width:480px">
<h1>${title}</h1><p>${body}</p></div></main></body></html>`;
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The link in every campaign message: withdraws marketing consent, recorded like any other withdrawal. */
export async function campaignUnsubscribe(req, res) {
  const token = String(req.params.token || '');
  const hit = /^[A-Za-z0-9_-]{20,64}$/.test(token) ? await withAdmin(async (c) => {
    const m = (await c.query(
      `SELECT m.id, m.tenant_id, m.customer_id, t.name AS business, cu.marketing_consent
         FROM campaign_messages m JOIN tenants t ON t.id = m.tenant_id LEFT JOIN customers cu ON cu.id = m.customer_id
        WHERE m.unsubscribe_token = $1`, [token])).rows[0];
    if (!m) return null;
    await c.query('UPDATE campaign_messages SET unsubscribed_at = coalesce(unsubscribed_at, now()) WHERE id = $1', [m.id]);
    if (m.customer_id && m.marketing_consent) {
      await c.query('UPDATE customers SET marketing_consent = false, consent_updated_at = now(), updated_at = now() WHERE id = $1', [m.customer_id]);
      await c.query(`INSERT INTO customer_consent_events (tenant_id, customer_id, consented, source) VALUES ($1, $2, false, 'unsubscribe_link')`,
        [m.tenant_id, m.customer_id]);
      await c.query(`INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details)
                     VALUES ($1, 'Customer (opt-out link)', 'customer.consent_withdrawn', 'customer', $2::text, '{"source":"unsubscribe_link"}')`, [m.tenant_id, m.customer_id]);
    }
    return m;
  }) : null;
  if (req.method === 'POST') return res.status(hit ? 200 : 404).json({ unsubscribed: Boolean(hit) });
  res.status(hit ? 200 : 404).type('html').send(hit
    ? page('Unsubscribed', `${escHtml(hit.business)} will not send you marketing messages any more. Receipts and replies to your own requests still reach you.`)
    : page('Link not recognised', 'This link is not valid. Ask the business directly to stop sending you messages.'));
}
