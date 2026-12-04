// US-1106: SaaS metrics (MRR, churn, trial conversion) for the platform team,
// and reconciliation of what we invoiced against what the payment provider
// actually charged.
//
// Definitions (all days in UTC):
// - A business is *paying* on a day when a paid or still-being-collected
//   (dunning) subscription invoice covers it. Its MRR is the monthly price of
//   that invoice's plan, the latest invoice winning after a plan change.
// - *Churned* on a day: paying the day before, not paying that day
//   (cancelled at period end, or written off by dunning).
// - A trial *ends* on its trial_ends_at day; it *converted* if the business
//   has started a paid subscription by then or since.
// - *Collected*: invoice amounts marked paid that day.
import { withAdmin } from './db.js';

const DAY = 86_400_000;
const iso = (d) => new Date(d).toISOString().slice(0, 10);

/** Recomputes the daily rows from `from` to `to` (inclusive, YYYY-MM-DD). */
export async function computeMetrics(from, to) {
  return withAdmin(async (c) => (await c.query(`
    WITH days AS (
      SELECT d::date AS day FROM generate_series($1::date - 1, $2::date, interval '1 day') d
    ), cover AS (
      SELECT DISTINCT ON (days.day, i.tenant_id) days.day, i.tenant_id, p.price_cents
        FROM days
        JOIN subscription_invoices i ON i.period_start <= days.day AND i.period_end > days.day AND i.created_at::date <= days.day
                                    AND i.status IN ('paid', 'failed') AND i.kind IN ('new', 'renewal', 'proration')
        JOIN plans p ON p.code = i.plan_code
       ORDER BY days.day, i.tenant_id, i.created_at DESC
    ), converted AS (
      SELECT tenant_id, min(created_at)::date AS day FROM subscription_invoices WHERE kind = 'new' AND status = 'paid' GROUP BY tenant_id
    ), out AS (
      SELECT d.day,
        coalesce((SELECT sum(price_cents) FROM cover WHERE cover.day = d.day), 0)::int AS mrr_cents,
        (SELECT count(*) FROM cover WHERE cover.day = d.day)::int AS paying_businesses,
        (SELECT count(*) FROM tenants t WHERE t.created_at::date <= d.day AND t.trial_ends_at::date > d.day
            AND NOT EXISTS (SELECT 1 FROM converted v WHERE v.tenant_id = t.id AND v.day <= d.day))::int AS trialing,
        (SELECT count(*) FROM subscription_invoices i WHERE i.kind = 'new' AND i.status = 'paid' AND i.created_at::date = d.day)::int AS new_subscriptions,
        (SELECT count(*) FROM cover y WHERE y.day = d.day - 1
            AND NOT EXISTS (SELECT 1 FROM cover x WHERE x.day = d.day AND x.tenant_id = y.tenant_id))::int AS churned,
        coalesce((SELECT sum(y.price_cents) FROM cover y WHERE y.day = d.day - 1
            AND NOT EXISTS (SELECT 1 FROM cover x WHERE x.day = d.day AND x.tenant_id = y.tenant_id)), 0)::int AS churned_mrr_cents,
        (SELECT count(*) FROM tenants t WHERE t.created_at::date = d.day)::int AS trials_started,
        (SELECT count(*) FROM tenants t WHERE t.trial_ends_at::date = d.day)::int AS trials_ended,
        (SELECT count(*) FROM tenants t JOIN converted v ON v.tenant_id = t.id WHERE t.trial_ends_at::date = d.day)::int AS trials_converted,
        coalesce((SELECT sum(amount_cents) FROM subscription_invoices i WHERE i.status = 'paid' AND i.paid_at::date = d.day), 0)::int AS collected_cents
      FROM days d WHERE d.day >= $1::date
    )
    INSERT INTO saas_metrics_daily (day, mrr_cents, paying_businesses, trialing, new_subscriptions, churned, churned_mrr_cents,
                                    trials_started, trials_ended, trials_converted, collected_cents, computed_at)
    SELECT out.*, now() FROM out
    ON CONFLICT (day) DO UPDATE SET mrr_cents = EXCLUDED.mrr_cents, paying_businesses = EXCLUDED.paying_businesses,
      trialing = EXCLUDED.trialing, new_subscriptions = EXCLUDED.new_subscriptions, churned = EXCLUDED.churned,
      churned_mrr_cents = EXCLUDED.churned_mrr_cents, trials_started = EXCLUDED.trials_started, trials_ended = EXCLUDED.trials_ended,
      trials_converted = EXCLUDED.trials_converted, collected_cents = EXCLUDED.collected_cents, computed_at = now()`,
  [from, to])).rowCount);
}

/**
 * The daily job: fills any missing days (up to 180 back) and refreshes the
 * last two, which can still change (late payments, today's events).
 */
export async function recordMetrics(now = new Date()) {
  const last = (await withAdmin((c) => c.query('SELECT max(day)::text AS day FROM saas_metrics_daily'))).rows[0].day;
  const start = last ? new Date(Math.min(new Date(last).getTime(), now.getTime() - DAY)) : new Date(now.getTime() - 180 * DAY);
  return computeMetrics(iso(start), iso(now));
}

const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);

/** Dashboard numbers: daily rows for the chart and the headline figures. */
export async function metricsSummary(days = 90) {
  const rows = (await withAdmin((c) => c.query(
    `SELECT day::text AS day, mrr_cents, paying_businesses, trialing, new_subscriptions, churned, churned_mrr_cents,
            trials_started, trials_ended, trials_converted, collected_cents, computed_at
       FROM saas_metrics_daily WHERE day > current_date - $1::int AND day <= current_date ORDER BY day`, [days]))).rows;
  const today = rows.at(-1);
  if (!today) return { rows, summary: null };
  const ago = (n) => rows[Math.max(0, rows.length - 1 - n)];
  const sum = (key, n) => rows.slice(-n).reduce((s, r) => s + r[key], 0);
  const base = ago(30);
  return {
    rows,
    summary: {
      as_of: today.day,
      computed_at: today.computed_at,
      mrr_cents: today.mrr_cents,
      arr_cents: today.mrr_cents * 12,
      mrr_30d_ago_cents: base.mrr_cents,
      mrr_growth_pct: pct(today.mrr_cents - base.mrr_cents, base.mrr_cents),
      paying_businesses: today.paying_businesses,
      arpa_cents: today.paying_businesses ? Math.round(today.mrr_cents / today.paying_businesses) : 0,
      trialing: today.trialing,
      new_30d: sum('new_subscriptions', 30),
      churned_30d: sum('churned', 30),
      logo_churn_30d_pct: pct(sum('churned', 30), base.paying_businesses),
      revenue_churn_30d_pct: pct(sum('churned_mrr_cents', 30), base.mrr_cents),
      trials_ended_90d: sum('trials_ended', 90),
      trials_converted_90d: sum('trials_converted', 90),
      trial_conversion_90d_pct: pct(sum('trials_converted', 90), sum('trials_ended', 90)),
      collected_30d_cents: sum('collected_cents', 30),
    },
  };
}

/**
 * Compares our paid invoices with the provider's charges, day by day, and
 * lists anything on one side only.
 */
export async function reconciliation(days = 30) {
  return withAdmin(async (c) => {
    const byDay = (await c.query(`
      WITH ours AS (
        SELECT paid_at::date AS day, count(*)::int AS n, sum(amount_cents)::int AS cents FROM subscription_invoices
         WHERE status = 'paid' AND amount_cents > 0 AND paid_at > current_date - $1::int GROUP BY 1
      ), theirs AS (
        SELECT created_at::date AS day, count(*)::int AS n, sum(amount_cents)::int AS cents FROM gateway_charges
         WHERE created_at > current_date - $1::int GROUP BY 1
      )
      SELECT coalesce(o.day, t.day)::text AS day, coalesce(o.n, 0) AS invoices, coalesce(o.cents, 0) AS invoiced_cents,
             coalesce(t.n, 0) AS charges, coalesce(t.cents, 0) AS charged_cents
        FROM ours o FULL JOIN theirs t ON t.day = o.day ORDER BY 1 DESC`, [days])).rows;
    const unmatched = (await c.query(`
      SELECT 'charge_without_invoice' AS kind, g.reference, g.amount_cents, g.created_at AS at, g.description, t.name AS tenant_name
        FROM gateway_charges g LEFT JOIN tenants t ON t.id = g.tenant_id
       WHERE g.created_at > current_date - $1::int
         AND NOT EXISTS (SELECT 1 FROM subscription_invoices i WHERE i.reference = g.reference AND i.status = 'paid' AND i.amount_cents = g.amount_cents)
      UNION ALL
      SELECT 'invoice_without_charge', i.reference, i.amount_cents, i.paid_at, i.kind, t.name
        FROM subscription_invoices i JOIN tenants t ON t.id = i.tenant_id
       WHERE i.status = 'paid' AND i.amount_cents > 0 AND i.paid_at > current_date - $1::int
         AND NOT EXISTS (SELECT 1 FROM gateway_charges g WHERE g.reference = i.reference AND g.amount_cents = i.amount_cents)
      ORDER BY at DESC LIMIT 100`, [days])).rows;
    const totals = byDay.reduce((t, r) => ({ invoiced_cents: t.invoiced_cents + r.invoiced_cents, charged_cents: t.charged_cents + r.charged_cents }),
      { invoiced_cents: 0, charged_cents: 0 });
    return { days: byDay.map((r) => ({ ...r, matches: r.invoiced_cents === r.charged_cents && r.invoices === r.charges })),
      unmatched, ...totals, reconciled: unmatched.length === 0 };
  });
}
