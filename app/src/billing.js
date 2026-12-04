// US-1104: subscription billing. Plan changes are prorated by the time left
// in the current period: an upgrade is charged now for the difference, a
// downgrade adds the unused difference to the account's credit, which later
// invoices use first. Cancelling takes effect at the end of the period.
//
// Payments go through a simulated gateway (no card is charged in this build).
import crypto from 'node:crypto';
import { withAdmin } from './db.js';
import { HttpError, badRequest } from './http.js';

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

// Simulated payment provider. Tests can make it decline.
export const gateway = {
  decline: false,
  async charge(amountCents) {
    if (amountCents <= 0) return { ok: true, reference: null };
    if (gateway.decline) return { ok: false, error: 'Card declined' };
    return { ok: true, reference: `MOCK-SUB-${crypto.randomBytes(4).toString('hex').toUpperCase()}` };
  },
};

async function invoice(client, { tenant, plan, kind, lines, subtotal, credit, start, end, charge }) {
  return (await client.query(
    `INSERT INTO subscription_invoices (tenant_id, plan_code, kind, lines, subtotal_cents, credit_applied_cents, amount_cents,
                                       status, period_start, period_end, reference)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz::date, $10::timestamptz::date, $11) RETURNING *`,
    [tenant.id, plan.code, kind, JSON.stringify(lines), subtotal, credit, Math.max(0, subtotal - credit), charge.ok ? 'paid' : 'failed',
      start, end, charge.reference || charge.error || 'No charge'])).rows[0];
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
export async function changePlan(client, code, now = new Date()) {
  const tenant = (await client.query('SELECT * FROM tenants FOR UPDATE')).rows[0];
  const plans = (await client.query('SELECT * FROM plans ORDER BY sort_order')).rows;
  const change = previewChange(tenant, plans, code, await usage(client), now);
  if (change.kind === 'same') throw badRequest(`You are already on ${change.plan.name}`);
  if (change.blocked.length) throw new HttpError(409, change.blocked.join(' '), { blocked: change.blocked });
  const charge = await gateway.charge(change.amount_due_cents);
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
 * subscription past due (dunning takes it from there).
 */
export async function renewSubscriptions(now = new Date()) {
  return withAdmin(async (client) => {
    const due = (await client.query(
      `SELECT t.*, p.price_cents, p.name AS plan_name FROM tenants t JOIN plans p ON p.code = t.plan_code
        WHERE t.subscription_status = 'active' AND t.current_period_end <= $1 FOR UPDATE OF t SKIP LOCKED`, [now])).rows;
    const out = { renewed: 0, canceled: 0, failed: 0 };
    for (const t of due) {
      if (t.cancel_at_period_end) {
        await client.query("UPDATE tenants SET subscription_status = 'canceled', canceled_at = $2 WHERE id = $1", [t.id, now]);
        out.canceled++;
        continue;
      }
      // Normally back to back; after a long gap, the new period starts today.
      const start = new Date(t.current_period_end) < new Date(now - 31 * DAY) ? now : new Date(t.current_period_end);
      const end = addMonth(start);
      const credit = Math.min(t.account_credit_cents, t.price_cents);
      const charge = await gateway.charge(t.price_cents - credit);
      await invoice(client, { tenant: t, plan: { code: t.plan_code }, kind: 'renewal', subtotal: t.price_cents,
        credit: charge.ok ? credit : 0, start, end, charge,
        lines: [{ description: `${t.plan_name} plan, one month`, amount_cents: t.price_cents }] });
      if (charge.ok) {
        await client.query(
          `UPDATE tenants SET current_period_start = $2, current_period_end = $3, account_credit_cents = account_credit_cents - $4 WHERE id = $1`,
          [t.id, start, end, credit]);
        out.renewed++;
      } else {
        await client.query("UPDATE tenants SET subscription_status = 'past_due' WHERE id = $1", [t.id]);
        out.failed++;
      }
    }
    return out;
  });
}
