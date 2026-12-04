// US-705: customer segments, and campaign delivery. A segment is a set of
// rules on a customer's visits and spend; it is evaluated when a campaign is
// sent, and consent is checked again for every single message.
import crypto from 'node:crypto';
import { adminPool, withAdmin } from './db.js';
import { config } from './config.js';
import { badRequest, int } from './http.js';
import { sendMail } from './mailer.js';
import { sendSms } from './sms.js';

const cents = (v, field) => (v === '' || v == null ? null : int(Math.round(Number(v) * 100), { field, min: 0, max: 1e11 }));
const days = (v, field) => int(v, { field, min: 1, max: 3650, required: false });

/** Normalises a segment from the form: amounts in currency units become cents. */
export function parseSegment(s = {}) {
  const seg = {
    visited_within_days: days(s.visited_within_days, 'Visited in the last'),
    not_visited_for_days: days(s.not_visited_for_days, 'Not visited for'),
    min_visits: int(s.min_visits, { field: 'Minimum visits', min: 0, max: 100000, required: false }),
    min_spend_cents: s.min_spend_cents != null ? int(s.min_spend_cents, { field: 'Minimum spend', min: 0 }) : cents(s.min_spend, 'Minimum spend'),
    max_spend_cents: s.max_spend_cents != null ? int(s.max_spend_cents, { field: 'Maximum spend', min: 0 }) : cents(s.max_spend, 'Maximum spend'),
    spend_within_days: days(s.spend_within_days, 'Spend over the last'),
    store_id: s.store_id || null,
  };
  if (seg.visited_within_days && seg.not_visited_for_days && seg.not_visited_for_days >= seg.visited_within_days) {
    throw badRequest('"Not visited for" must be shorter than "visited in the last", or no one can match');
  }
  if (seg.min_spend_cents != null && seg.max_spend_cents != null && seg.min_spend_cents > seg.max_spend_cents) {
    throw badRequest('Minimum spend is more than maximum spend');
  }
  return Object.fromEntries(Object.entries(seg).filter(([, v]) => v != null));
}

/** Plain-language summary of a segment, for lists and confirmations. */
export function describeSegment(s, money = (c) => (c / 100).toFixed(2)) {
  const parts = [];
  if (s.visited_within_days) parts.push(`visited in the last ${s.visited_within_days} days`);
  if (s.not_visited_for_days) parts.push(`not visited for ${s.not_visited_for_days} days`);
  if (s.min_visits) parts.push(`at least ${s.min_visits} visits`);
  const over = s.spend_within_days ? ` in the last ${s.spend_within_days} days` : '';
  if (s.min_spend_cents != null && s.max_spend_cents != null) parts.push(`spent ${money(s.min_spend_cents)}–${money(s.max_spend_cents)}${over}`);
  else if (s.min_spend_cents != null) parts.push(`spent at least ${money(s.min_spend_cents)}${over}`);
  else if (s.max_spend_cents != null) parts.push(`spent at most ${money(s.max_spend_cents)}${over}`);
  return parts.length ? parts.join(', ') : 'all customers';
}

/**
 * Customers in a segment, with their stats, in the tenant's transaction.
 * Erased customers are never included. `channel` adds consent and reachability flags.
 */
export async function segmentCustomers(c, seg, channel, { limit = null } = {}) {
  const rows = (await c.query(
    `WITH stats AS (
       SELECT cu.id, cu.name, cu.email, cu.phone, cu.phone_digits, cu.marketing_consent, cu.points_balance,
              count(s.id) FILTER (WHERE s.kind = 'sale')::int AS visits,
              max(s.sold_at) AS last_visit,
              coalesce(sum(s.total_cents) FILTER (WHERE $6::int IS NULL OR s.sold_at >= now() - make_interval(days => $6::int)), 0)::bigint AS spent_cents
         FROM customers cu
         LEFT JOIN sales s ON s.customer_id = cu.id AND ($7::uuid IS NULL OR s.store_id = $7::uuid)
        WHERE cu.anonymised_at IS NULL
        GROUP BY cu.id)
     SELECT * FROM stats
      WHERE ($1::int IS NULL OR last_visit >= now() - make_interval(days => $1::int))
        AND ($2::int IS NULL OR last_visit IS NULL OR last_visit < now() - make_interval(days => $2::int))
        AND ($3::int IS NULL OR visits >= $3::int)
        AND ($4::bigint IS NULL OR spent_cents >= $4::bigint)
        AND ($5::bigint IS NULL OR spent_cents <= $5::bigint)
        AND ($7::uuid IS NULL OR visits > 0)
      ORDER BY last_visit DESC NULLS LAST, name`,
    [seg.visited_within_days ?? null, seg.not_visited_for_days ?? null, seg.min_visits ?? null, seg.min_spend_cents ?? null,
      seg.max_spend_cents ?? null, seg.spend_within_days ?? null, seg.store_id ?? null])).rows;
  const out = rows.map((r) => ({ ...r, spent_cents: Number(r.spent_cents),
    reachable: channel === 'sms' ? r.phone_digits.length >= 9 : Boolean(r.email) }));
  return limit ? out.slice(0, limit) : out;
}

export async function previewSegment(c, seg, channel) {
  const all = await segmentCustomers(c, seg, channel);
  const consenting = all.filter((r) => r.marketing_consent);
  const recipients = consenting.filter((r) => r.reachable);
  return {
    matching: all.length,
    consenting: consenting.length,
    no_consent: all.length - consenting.length,
    unreachable: consenting.length - recipients.length,
    recipients: recipients.length,
    sample: recipients.slice(0, 8).map((r) => ({ id: r.id, name: r.name, visits: r.visits, spent_cents: r.spent_cents, last_visit: r.last_visit })),
  };
}

/** Snapshots the recipients of a campaign as queued messages. Returns how many. */
export async function queueCampaign(c, campaign) {
  const recipients = (await segmentCustomers(c, campaign.segment, campaign.channel)).filter((r) => r.marketing_consent && r.reachable);
  for (const r of recipients) {
    await c.query(
      `INSERT INTO campaign_messages (tenant_id, campaign_id, customer_id, address, unsubscribe_token)
       VALUES (current_tenant_id(), $1, $2, $3, $4)`,
      [campaign.id, r.id, campaign.channel === 'sms' ? r.phone : r.email, crypto.randomBytes(18).toString('base64url')]);
  }
  return recipients.length;
}

const optOutUrl = (token) => `${config.appUrl}/api/campaign-unsubscribe/${token}`;

/** Fills in {{first_name}}, {{name}}, {{points}} and {{business}}. */
export function personalise(text, { name = '', points = 0, business = '' }) {
  const first = String(name).trim().split(/\s+/)[0] || 'there';
  return String(text).replace(/\{\{\s*(first_name|name|points|business)\s*\}\}/g, (_, k) =>
    ({ first_name: first, name: name || 'there', points: String(points), business })[k]);
}

/** The exact message a customer gets, opt-out included. */
export function compose(campaign, { name, points, business, token }) {
  const body = personalise(campaign.body, { name, points, business });
  if (campaign.channel === 'sms') return { text: `${body}\nOpt out: ${optOutUrl(token)}` };
  return {
    subject: personalise(campaign.subject, { name, points, business }),
    text: `${body}\n\n--\nYou are receiving this because you agreed to hear from ${business}.\nUnsubscribe: ${optOutUrl(token)}\n`,
    headers: { 'List-Unsubscribe': `<${optOutUrl(token)}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}

/**
 * Background job (every 15s): sends queued campaign messages, across all
 * businesses. Consent is re-read for each message, so a customer who opts out
 * after the campaign started is skipped.
 */
export async function deliverCampaigns({ batch = 200 } = {}) {
  await adminPool.query("UPDATE campaigns SET status = 'sending' WHERE status = 'scheduled' AND sent_at <= now()");
  const msgs = await withAdmin(async (c) => {
    const rows = (await c.query(
      `SELECT m.id, m.tenant_id, m.campaign_id, m.address, m.unsubscribe_token, m.attempts,
              ca.channel, ca.subject, ca.body, ca.status AS campaign_status, t.name AS business, t.status AS tenant_status, t.closed_at,
              cu.name, cu.points_balance, cu.marketing_consent, cu.anonymised_at
         FROM campaign_messages m JOIN campaigns ca ON ca.id = m.campaign_id JOIN tenants t ON t.id = m.tenant_id
         LEFT JOIN customers cu ON cu.id = m.customer_id
        WHERE m.status = 'queued' AND ca.status <> 'scheduled' ORDER BY m.id LIMIT $1 FOR UPDATE OF m SKIP LOCKED`, [batch])).rows;
    // Claim them, so a second instance does not send the same messages.
    if (rows.length) await c.query(`UPDATE campaign_messages SET status = 'sent', attempts = attempts + 1, sent_at = now() WHERE id = ANY($1)`, [rows.map((r) => r.id)]);
    return rows;
  });
  const out = { delivered: 0, failed: 0, skipped: 0 };
  for (const m of msgs) {
    let status;
    let error = '';
    let ref = null;
    if (m.campaign_status === 'cancelled') { status = 'skipped'; error = 'Campaign cancelled'; }
    else if (m.tenant_status !== 'active' || m.closed_at) { status = 'skipped'; error = 'Business not active'; }
    else if (!m.name || m.anonymised_at) { status = 'skipped'; error = 'Customer erased'; }
    else if (!m.marketing_consent) { status = 'skipped'; error = 'Consent withdrawn before sending'; }
    else {
      const msg = compose(m, { name: m.name, points: m.points_balance, business: m.business, token: m.unsubscribe_token });
      try {
        if (m.channel === 'sms') {
          const r = await sendSms({ to: m.address, text: msg.text });
          ({ status, error, ref } = r);
        } else if (/\.invalid$/i.test(m.address)) {
          // The simulated email provider bounces addresses at .invalid domains.
          status = 'bounced'; error = 'Mailbox does not exist'; ref = `MAIL-${crypto.randomBytes(6).toString('hex')}`;
        } else {
          await sendMail({ to: m.address, subject: msg.subject, text: msg.text, headers: msg.headers });
          status = 'delivered'; ref = `MAIL-${crypto.randomBytes(6).toString('hex')}`;
        }
      } catch (err) {
        status = 'failed'; error = String(err.message).slice(0, 200);
      }
    }
    await adminPool.query(
      `UPDATE campaign_messages SET status = $2, error = $3, provider_ref = $4,
              delivered_at = CASE WHEN $2 = 'delivered' THEN now() END WHERE id = $1`, [m.id, status, error, ref]);
    if (status === 'delivered') out.delivered++;
    else if (status === 'skipped') out.skipped++;
    else out.failed++;
  }
  // Campaigns with nothing left to send are finished.
  await adminPool.query(
    `UPDATE campaigns ca SET status = 'sent', finished_at = now()
      WHERE ca.status = 'sending' AND NOT EXISTS (SELECT 1 FROM campaign_messages m WHERE m.campaign_id = ca.id AND m.status = 'queued')`);
  return out;
}

/** Delivery statistics, and the sales that followed, for one campaign (tenant transaction). */
export async function campaignStats(c, id, sentAt) {
  const s = (await c.query(
    `SELECT count(*)::int AS recipients,
            count(*) FILTER (WHERE status = 'queued')::int AS queued,
            count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
            count(*) FILTER (WHERE status IN ('failed', 'bounced'))::int AS failed,
            count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
            count(*) FILTER (WHERE unsubscribed_at IS NOT NULL)::int AS unsubscribed
       FROM campaign_messages WHERE campaign_id = $1`, [id])).rows[0];
  // Customers who came back within 14 days of the campaign.
  const back = sentAt ? (await c.query(
    `SELECT count(DISTINCT sa.customer_id)::int AS returned, coalesce(sum(sa.total_cents), 0)::bigint AS revenue_cents
       FROM campaign_messages m JOIN sales sa ON sa.customer_id = m.customer_id AND sa.kind = 'sale'
      WHERE m.campaign_id = $1 AND m.status = 'delivered' AND sa.sold_at > $2 AND sa.sold_at <= $2::timestamptz + interval '14 days'`,
    [id, sentAt])).rows[0] : { returned: 0, revenue_cents: 0 };
  const rate = (n) => (s.recipients ? Math.round((1000 * n) / s.recipients) / 10 : null);
  return { ...s, delivery_rate_pct: rate(s.delivered), returned: back.returned, revenue_cents: Number(back.revenue_cents),
    return_rate_pct: s.delivered ? Math.round((1000 * back.returned) / s.delivered) / 10 : null };
}
