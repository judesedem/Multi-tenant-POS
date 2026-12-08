// US-1104: subscription billing. Plan changes are prorated by the time left
// in the current period: an upgrade is charged now for the difference, a
// downgrade adds the unused difference to the account's credit, which later
// invoices use first. Cancelling takes effect at the end of the period.
//
// Payments go through a simulated gateway (no card is charged in this build).
import crypto from 'node:crypto';
import { adminPool, withAdmin } from './db.js';
import { HttpError, badRequest } from './http.js';
import { config } from './config.js';
import { sendMail } from './mailer.js';
import { sqlHasPermission, sqlHasPermissionParams } from './permissions.js';

const DAY = 86_400_000;

/** Adds one calendar month, keeping the day where possible (Jan 31 → Feb 28). */
export function addMonth(date) {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * The money for moving from one plan to another part way through a period.
 * Works in whole days left (a started day counts as used), which is how
 * customers check it.
 */
export function prorate({ oldPrice, newPrice, periodStart, periodEnd, now = new Date(), credit = 0 }) {
  const totalDays = Math.max(1, Math.round((new Date(periodEnd) - new Date(periodStart)) / DAY));
  const daysLeft = Math.min(totalDays, Math.max(0, Math.floor((new Date(periodEnd) - new Date(now)) / DAY)));
  const unusedOld = Math.round((oldPrice * daysLeft) / totalDays);
  const remainingNew = Math.round((newPrice * daysLeft) / totalDays);
  const net = remainingNew - unusedOld;
  const creditApplied = net > 0 ? Math.min(credit, net) : 0;
  return {
    days_left: daysLeft,
    total_days: totalDays,
    lines: [
      { description: `Unused time on current plan (${daysLeft} of ${totalDays} days)`, amount_cents: -unusedOld },
      { description: `Remaining time on new plan (${daysLeft} of ${totalDays} days)`, amount_cents: remainingNew },
    ],
    subtotal_cents: net,
    credit_applied_cents: creditApplied,
    amount_due_cents: Math.max(0, net - creditApplied),
    credit_added_cents: Math.max(0, -net),
  };
}

export async function usage(client) {
  return (await client.query(`SELECT
      (SELECT count(*)::int FROM stores WHERE active) AS stores,
      (SELECT count(*)::int FROM registers WHERE active) AS registers,
      (SELECT count(*)::int FROM memberships WHERE active) AS users`)).rows[0];
}

/** What is over the plan's limits, as sentences; empty if it fits. */
export function overLimits(plan, used) {
  const names = { stores: ['store', 'stores'], registers: ['register', 'registers'], users: ['staff member', 'staff members'] };
  return Object.keys(names).filter((k) => used[k] > plan[`max_${k}`]).map((k) => {
    const n = used[k] - plan[`max_${k}`];
    return `You have ${used[k]} active ${names[k][1]}; ${plan.name} allows ${plan[`max_${k}`]}. Deactivate ${n} ${names[k][n === 1 ? 0 : 1]} first.`;
  });
}

// Simulated payment provider. Tests can make it decline. Its own ledger
// (gateway_charges) is written outside our transactions, as a real
// provider's would be, so reconciliation (US-1106) can compare the two.
export const gateway = {
  decline: false,
  // F6: idempotencyKey, as a real provider takes one: the same key returns
  // the first charge instead of charging again (a retry after our commit failed).
  async charge(amountCents, { tenantId = null, description = '', idempotencyKey = null } = {}) {
    if (amountCents <= 0) return { ok: true, reference: null };
    if (idempotencyKey) {
      const prior = (await adminPool.query('SELECT reference FROM gateway_charges WHERE idempotency_key = $1', [idempotencyKey])).rows[0];
      if (prior) return { ok: true, reference: prior.reference, replayed: true };
    }
    if (gateway.decline) return { ok: false, error: 'Card declined' };
    const reference = `MOCK-SUB-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    await adminPool.query(
      'INSERT INTO gateway_charges (reference, tenant_id, amount_cents, description, idempotency_key) VALUES ($1, $2, $3, $4, $5)',
      [reference, tenantId, amountCents, description, idempotencyKey]);
    return { ok: true, reference };
  },
};

async function invoice(client, { tenant, plan, kind, lines, subtotal, credit, start, end, charge, retryAt = null }) {
  return (await client.query(
    `INSERT INTO subscription_invoices (tenant_id, plan_code, kind, lines, subtotal_cents, credit_applied_cents, amount_cents,
                                       status, period_start, period_end, reference, last_error, next_retry_at, paid_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz::date, $10::timestamptz::date, $11, $12, $13,
             CASE WHEN $8::text = 'paid' THEN now() END) RETURNING *`,
    [tenant.id, plan.code, kind, JSON.stringify(lines), subtotal, credit, Math.max(0, subtotal - credit), charge.ok ? 'paid' : 'failed',
      start, end, charge.reference || 'No charge', charge.ok ? '' : charge.error, retryAt])).rows[0];
}

/**
 * Works out a plan change without making it. `tenant` is the tenants row,
 * `plans` all plans; returns the kind of change, money and any blockers.
 */
export function previewChange(tenant, plans, code, used, now = new Date()) {
  const plan = plans.find((p) => p.code === code);
  if (!plan) throw badRequest('Unknown plan');
  const current = plans.find((p) => p.code === tenant.plan_code);
  const blocked = overLimits(plan, used);
  if (tenant.subscription_status === 'past_due') blocked.unshift('Pay your unpaid invoice (Plan & billing → Invoices) before changing plan.');
  const inPeriod = tenant.subscription_status === 'active' && tenant.current_period_end && new Date(tenant.current_period_end) > now;
  if (inPeriod && code === tenant.plan_code) return { kind: 'same', plan, blocked: [] };
  if (!inPeriod) {
    // Starting (or restarting) a subscription: a full month from today.
    const credit = Math.min(tenant.account_credit_cents, plan.price_cents);
    const end = addMonth(now);
    return { kind: 'new', plan, blocked, period_start: now, period_end: end,
      lines: [{ description: `${plan.name} plan, one month`, amount_cents: plan.price_cents }],
      subtotal_cents: plan.price_cents, credit_applied_cents: credit, amount_due_cents: plan.price_cents - credit, credit_added_cents: 0 };
  }
  const p = prorate({ oldPrice: current.price_cents, newPrice: plan.price_cents, periodStart: tenant.current_period_start,
    periodEnd: tenant.current_period_end, now, credit: tenant.account_credit_cents });
  p.lines[0].description = `Unused time on ${current.name} (${p.days_left} of ${p.total_days} days)`;
  p.lines[1].description = `Remaining time on ${plan.name} (${p.days_left} of ${p.total_days} days)`;
  return { kind: plan.price_cents > current.price_cents ? 'upgrade' : 'downgrade', plan, blocked,
    period_start: tenant.current_period_start, period_end: tenant.current_period_end, ...p };
}

/** Makes a plan change in the caller's transaction. */
export async function changePlan(client, code, now = new Date(), { idempotencyKey = null } = {}) {
  // F6: NO KEY UPDATE, not UPDATE: it still keeps two plan changes apart, but
  // lets sales go on inserting rows that reference the business (their foreign
  // key check takes KEY SHARE, which FOR UPDATE would block).
  const tenant = (await client.query('SELECT * FROM tenants FOR NO KEY UPDATE')).rows[0];
  const plans = (await client.query('SELECT * FROM plans ORDER BY sort_order')).rows;
  const change = previewChange(tenant, plans, code, await usage(client), now);
  if (change.kind === 'same') throw badRequest(`You are already on ${change.plan.name}`);
  if (change.blocked.length) throw new HttpError(409, change.blocked.join(' '), { blocked: change.blocked });
  const charge = await gateway.charge(change.amount_due_cents, { tenantId: tenant.id, description: `${change.kind} ${code}`,
    idempotencyKey: idempotencyKey && `plan:${tenant.id}:${idempotencyKey}` });
  if (!charge.ok) throw new HttpError(402, `Payment failed: ${charge.error}. Your plan has not changed.`);
  const inv = await invoice(client, { tenant, plan: change.plan, kind: change.kind === 'new' ? 'new' : 'proration', lines: change.lines,
    subtotal: change.subtotal_cents, credit: change.credit_applied_cents, start: now, end: change.period_end, charge });
  await client.query(
    `UPDATE tenants SET plan_code = $1, subscription_status = 'active', cancel_at_period_end = false, canceled_at = NULL,
            current_period_start = $2, current_period_end = $3,
            account_credit_cents = account_credit_cents - $4 + $5`,
    [code, change.period_start, change.period_end, change.credit_applied_cents, change.credit_added_cents]);
  return { ...change, invoice: inv };
}

/**
 * Renews subscriptions whose period has ended (all businesses), or ends
 * those cancelled at period end. Returns counts. A declined renewal makes the
 * subscription past due and starts dunning; the business keeps working while
 * the charge is retried.
 */
export async function renewSubscriptions(now = new Date()) {
  const schedule = await retrySchedule();
  const reminders = [];
  const counts = { renewed: 0, canceled: 0, failed: 0 };
  // F6: one business per transaction, so a slow payment provider holds one
  // tenants row at a time rather than every business due this hour.
  const dueIds = (await adminPool.query(
    "SELECT id FROM tenants WHERE subscription_status = 'active' AND current_period_end <= $1 ORDER BY current_period_end", [now])).rows;
  for (const { id } of dueIds) {
    await withAdmin(async (client) => {
      const t = (await client.query(
        `SELECT t.*, p.price_cents, p.name AS plan_name FROM tenants t JOIN plans p ON p.code = t.plan_code
          WHERE t.id = $1 AND t.subscription_status = 'active' AND t.current_period_end <= $2 FOR NO KEY UPDATE OF t SKIP LOCKED`, [id, now])).rows[0];
      if (!t) return; // renewed meanwhile, or being renewed elsewhere
      if (t.cancel_at_period_end) {
        await client.query("UPDATE tenants SET subscription_status = 'canceled', canceled_at = $2 WHERE id = $1", [t.id, now]);
        counts.canceled++;
        return;
      }
      // Normally back to back; after a long gap, the new period starts today.
      const start = new Date(t.current_period_end) < new Date(now - 31 * DAY) ? now : new Date(t.current_period_end);
      const end = addMonth(start);
      const credit = Math.min(t.account_credit_cents, t.price_cents);
      // Keyed by the period being paid for: if this transaction fails after the
      // charge, the next run gets the same charge back instead of a second one.
      const charge = await gateway.charge(t.price_cents - credit, { tenantId: t.id, description: `renewal ${t.plan_code}`,
        idempotencyKey: `renewal:${t.id}:${new Date(t.current_period_end).toISOString()}` });
      const retryAt = charge.ok ? null : new Date(now.getTime() + schedule[0] * DAY);
      const inv = await invoice(client, { tenant: t, plan: { code: t.plan_code }, kind: 'renewal', subtotal: t.price_cents,
        credit, start, end, charge, retryAt,
        lines: [{ description: `${t.plan_name} plan, one month`, amount_cents: t.price_cents }] });
      // The new period starts either way: the business keeps trading while
      // a failed charge is retried.
      await client.query(
        `UPDATE tenants SET current_period_start = $2, current_period_end = $3, account_credit_cents = account_credit_cents - $4,
                subscription_status = $5, past_due_since = CASE WHEN $5 = 'past_due' THEN $6 ELSE past_due_since END WHERE id = $1`,
        [t.id, start, end, credit, charge.ok ? 'active' : 'past_due', now]);
      if (charge.ok) counts.renewed++;
      else {
        counts.failed++;
        await systemAudit(client, t.id, 'billing.payment_failed', inv.id, { amount_cents: inv.amount_cents, error: charge.error, attempt: 1 });
        reminders.push({ tenantId: t.id, inv, retryAt, finalAt: dunningEnd(now, schedule) });
      }
    }).catch((err) => console.error('[billing] renewal failed', id, err));
  }
  for (const r of reminders) await remind(r).catch((err) => console.error('[billing] reminder failed', err));
  return counts;
}

// ---------------------------------------------------------------- dunning (US-1105)

export const MAX_RETRIES = 6;
export async function retrySchedule() {
  return (await withAdmin((c) => c.query('SELECT dunning_retry_days FROM platform_settings'))).rows[0]?.dunning_retry_days || [1, 3, 7];
}
/** Checks a schedule typed in by the platform team: increasing days after the first failure. */
export function parseSchedule(raw) {
  const days = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,]+/)).filter((d) => d !== '').map(Number);
  if (!days.length || days.length > MAX_RETRIES) throw badRequest(`Give between 1 and ${MAX_RETRIES} retry days`);
  if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 60)) throw badRequest('Retry days must be whole numbers from 1 to 60');
  if (days.some((d, i) => i && d <= days[i - 1])) throw badRequest('Retry days must go up, e.g. 1, 3, 7');
  return days;
}
const dunningEnd = (firstFailure, schedule) => new Date(new Date(firstFailure).getTime() + schedule.at(-1) * DAY);

async function systemAudit(client, tenantId, action, entityId, details) {
  await client.query(
    `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details) VALUES ($1, 'System', $2, 'subscription_invoice', $3, $4)`,
    [tenantId, action, String(entityId), details]);
}

async function billingContacts(tenantId) {
  return withAdmin(async (c) => (await c.query(
    `SELECT u.email, u.full_name, t.name AS business FROM memberships m JOIN users u ON u.id = m.user_id JOIN tenants t ON t.id = m.tenant_id
      WHERE m.tenant_id = $3 AND m.active AND ${sqlHasPermission('m', 1)}`,
    [...sqlHasPermissionParams('billing.manage'), tenantId])).rows);
}

const usd = (c) => `$${(c / 100).toFixed(2)}`;
const day = (d) => new Date(d).toISOString().slice(0, 10);

async function remind({ tenantId, inv, retryAt, finalAt, suspended = false, recovered = false }) {
  for (const to of await billingContacts(tenantId)) {
    const subject = recovered ? `Payment received: ${to.business} is paid up`
      : suspended ? `${to.business} has been suspended for non-payment`
        : `Payment of ${usd(inv.amount_cents)} for ${to.business} failed`;
    const text = recovered
      ? `Hi ${to.full_name},\n\nThanks, we have received ${usd(inv.amount_cents)}. Your TillCloud subscription is active again.\n`
      : suspended
        ? `Hi ${to.full_name},\n\nWe tried several times but could not collect ${usd(inv.amount_cents)} for your TillCloud subscription, `
          + `so ${to.business} has been suspended. Your data is kept. Contact support to pay and reactivate the account.\n`
        : `Hi ${to.full_name},\n\nWe could not take ${usd(inv.amount_cents)} for your TillCloud subscription (${inv.last_error || 'declined'}). `
          + `We will try again on ${day(retryAt)}. To avoid interruption, update your card or pay now in ${config.appUrl}/#/settings `
          + `(Settings → Plan & billing).\n\nIf it is still unpaid on ${day(finalAt)}, the account will be suspended and the tills will stop selling.\n`;
    await sendMail({ to: to.email, subject, text });
  }
}

/** Marks a failed invoice paid and the subscription active again. */
async function recovered(client, inv, reference, actor = 'System') {
  await client.query(`UPDATE subscription_invoices SET status = 'paid', reference = $2, paid_at = now(), next_retry_at = NULL,
                             attempts = attempts + 1, last_error = '' WHERE id = $1`, [inv.id, reference]);
  // Only lifts past_due; a suspended business stays suspended until the platform team reactivates it.
  await client.query(`UPDATE tenants SET subscription_status = 'active', past_due_since = NULL
                       WHERE id = $1 AND subscription_status = 'past_due'
                         AND NOT EXISTS (SELECT 1 FROM subscription_invoices i WHERE i.tenant_id = $1 AND i.status = 'failed' AND i.id <> $2)`,
  [inv.tenant_id, inv.id]);
  await client.query(
    `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details) VALUES ($1, $2, 'billing.payment_recovered', 'subscription_invoice', $3, $4)`,
    [inv.tenant_id, actor, String(inv.id), { amount_cents: inv.amount_cents, reference, attempt: inv.attempts + 1 }]);
}

/**
 * Retries failed subscription charges that are due (all businesses). After
 * the last retry fails the invoice is written off and the business suspended.
 */
export async function runDunning(now = new Date(), { invoiceId = null } = {}) {
  const schedule = await retrySchedule();
  const mails = [];
  const out = await withAdmin(async (client) => {
    const due = (await client.query(
      `SELECT i.*, t.past_due_since FROM subscription_invoices i JOIN tenants t ON t.id = i.tenant_id
        WHERE i.status = 'failed' AND t.status = 'active' AND t.closed_at IS NULL
          AND ($2::uuid IS NULL AND i.next_retry_at <= $1 OR i.id = $2)
        ORDER BY i.next_retry_at FOR UPDATE OF i SKIP LOCKED`, [now, invoiceId])).rows;
    const counts = { recovered: 0, retrying: 0, suspended: 0 };
    for (const inv of due) {
      // Keyed by attempt: a retry whose result was not recorded gets the same charge back.
      const charge = await gateway.charge(inv.amount_cents, { tenantId: inv.tenant_id, description: `retry ${inv.id}`,
        idempotencyKey: `retry:${inv.id}:${inv.attempts}` });
      if (charge.ok) {
        await recovered(client, inv, charge.reference);
        mails.push({ tenantId: inv.tenant_id, inv, recovered: true });
        counts.recovered++;
        continue;
      }
      const attempts = inv.attempts + 1;
      const firstFailure = inv.past_due_since || inv.created_at;
      // Retry n (1-based) happens schedule[n-1] days after the first failure.
      const nextDay = schedule[attempts - 1];
      if (nextDay != null) {
        const retryAt = new Date(new Date(firstFailure).getTime() + nextDay * DAY);
        await client.query('UPDATE subscription_invoices SET attempts = $2, last_error = $3, next_retry_at = $4 WHERE id = $1',
          [inv.id, attempts, charge.error, retryAt < now ? now : retryAt]);
        await systemAudit(client, inv.tenant_id, 'billing.payment_failed', inv.id, { amount_cents: inv.amount_cents, error: charge.error, attempt: attempts });
        mails.push({ tenantId: inv.tenant_id, inv: { ...inv, last_error: charge.error }, retryAt, finalAt: dunningEnd(firstFailure, schedule) });
        counts.retrying++;
      } else {
        await client.query(`UPDATE subscription_invoices SET status = 'uncollectible', attempts = $2, last_error = $3, next_retry_at = NULL
                             WHERE id = $1`, [inv.id, attempts, charge.error]);
        await client.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [inv.tenant_id]);
        await client.query(
          `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details) VALUES ($1, 'System', 'tenant.suspended', 'tenant', $3, $2)`,
          [inv.tenant_id, { reason: 'Subscription unpaid after dunning', invoice_id: inv.id, attempts }, String(inv.tenant_id)]);
        mails.push({ tenantId: inv.tenant_id, inv, suspended: true });
        counts.suspended++;
      }
    }
    return counts;
  });
  for (const m of mails) await remind(m).catch((err) => console.error('[billing] reminder failed', err));
  return out;
}

/** Thanks the business for a payment that ended dunning (after commit). */
export const sendRecoveredMail = (inv) => remind({ tenantId: inv.tenant_id, inv, recovered: true })
  .catch((err) => console.error('[billing] receipt failed', err));

/** The business pays a failed invoice now (Settings → Plan & billing). */
export async function payInvoice(client, id, actor, { idempotencyKey = null } = {}) {
  const inv = (await client.query("SELECT * FROM subscription_invoices WHERE id = $1 FOR UPDATE", [id])).rows[0];
  if (!inv || inv.status !== 'failed') throw badRequest('There is no unpaid invoice with that id');
  const charge = await gateway.charge(inv.amount_cents, { tenantId: inv.tenant_id, description: `paid by business ${inv.id}`,
    idempotencyKey: idempotencyKey && `pay:${inv.id}:${idempotencyKey}` });
  if (!charge.ok) {
    await client.query('UPDATE subscription_invoices SET last_error = $2 WHERE id = $1', [id, charge.error]);
    throw new HttpError(402, `Payment failed: ${charge.error}. Try another card.`);
  }
  await recovered(client, inv, charge.reference, actor);
  return (await client.query('SELECT * FROM subscription_invoices WHERE id = $1', [id])).rows[0];
}

// US-1103: emails on days 7, 12 and 14 of the free trial (day 1 is sign-up).
export const TRIAL_REMINDER_DAYS = [7, 12, 14];

export async function sendTrialReminders(now = new Date()) {
  const due = (await adminPool.query(
    `SELECT t.id, t.name, t.trial_ends_at, t.trial_reminders_sent,
            floor(extract(epoch FROM $1::timestamptz - (t.trial_ends_at - interval '14 days')) / 86400)::int + 1 AS day
       FROM tenants t
      WHERE t.subscription_status = 'trialing' AND t.status = 'active' AND t.closed_at IS NULL
        AND t.trial_ends_at > $1::timestamptz - interval '1 day'`, [now])).rows;
  let sent = 0;
  for (const t of due) {
    const days = TRIAL_REMINDER_DAYS.filter((d) => d <= t.day && !t.trial_reminders_sent.includes(d));
    if (!days.length) continue;
    // Marked first, in one statement, so two instances cannot both send. A job
    // that was off for days sends one email, not a backlog.
    const claimed = await adminPool.query(
      'UPDATE tenants SET trial_reminders_sent = trial_reminders_sent || $2::int[] WHERE id = $1 AND NOT trial_reminders_sent && $2::int[]',
      [t.id, days]);
    if (!claimed.rowCount) continue;
    const owners = (await adminPool.query(
      `SELECT u.email, u.full_name FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = $1 AND m.role = 'owner' AND m.active`, [t.id])).rows;
    const ends = t.trial_ends_at.toISOString().slice(0, 10);
    for (const o of owners) {
      await sendMail({
        to: o.email,
        subject: `Your TillCloud free trial ends on ${ends}`,
        text: `Hi ${o.full_name},\n\nThe free trial for ${t.name} ends on ${ends}. Choose a plan to keep selling:\n\n${config.appUrl}/#/settings\n\n`
          + 'Your data is kept for at least 30 days after the trial ends.',
      }).then(() => { sent += 1; }, (err) => console.error('[billing] trial reminder failed', err.message));
    }
  }
  return sent;
}
