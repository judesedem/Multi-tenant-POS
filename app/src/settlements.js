// US-507: daily gateway settlements. In production each gateway sends its own
// statement (an API call or a file); here the simulated gateways issue one per
// closed business day from what passed through them:
//   card          → every card payment the acquirer captured
//   mobile_money  → every request the provider confirmed (by confirmation time)
// Typed-in mobile money references never went through the provider, and a
// customer charged without a finished sale is on the statement but not in the
// tills, so those days show a difference to look into.
import crypto from 'node:crypto';

export const FEE_BPS = { card: 250, mobile_money: 100 }; // 2.5% and 1%
const MAX_DAYS = 90;

/** Issues the statements for closed days that do not have one yet. Runs inside a tenant transaction. */
export async function closeSettlements(client) {
  const { timezone, created_at: createdAt } = (await client.query('SELECT timezone, created_at FROM tenants')).rows[0];
  const days = (await client.query(
    `SELECT d::date::text AS day FROM generate_series(
        greatest(($2::timestamptz AT TIME ZONE $1)::date, (now() AT TIME ZONE $1)::date - $3::int),
        (now() AT TIME ZONE $1)::date - 1, '1 day') d
      WHERE NOT EXISTS (SELECT 1 FROM settlement_batches b WHERE b.business_date = d::date AND b.gateway = 'card')`,
    [timezone, createdAt, MAX_DAYS])).rows.map((r) => r.day);
  if (!days.length) return 0;
  const local = (col) => `(${col} AT TIME ZONE $1)::date`;
  const card = (await client.query(
    `SELECT ${local('s.sold_at')}::text AS day,
            coalesce(sum(p.amount_cents) FILTER (WHERE p.amount_cents > 0), 0)::int AS gross,
            coalesce(sum(p.amount_cents) FILTER (WHERE p.amount_cents < 0), 0)::int AS refunds,
            count(*)::int AS n
       FROM payments p JOIN sales s ON s.id = p.sale_id
      WHERE p.method = 'card' AND ${local('s.sold_at')} = ANY($2::date[]) GROUP BY 1`, [timezone, days])).rows;
  const momo = (await client.query(
    `SELECT day::text, sum(gross)::int AS gross, sum(refunds)::int AS refunds, sum(n)::int AS n FROM (
       SELECT ${local('confirmed_at')} AS day, amount_cents AS gross, 0 AS refunds, 1 AS n
         FROM momo_requests WHERE status = 'successful' AND ${local('confirmed_at')} = ANY($2::date[])
       UNION ALL
       SELECT ${local('s.sold_at')}, 0, p.amount_cents, 1
         FROM payments p JOIN sales s ON s.id = p.sale_id
        WHERE p.method = 'mobile_money' AND p.amount_cents < 0 AND ${local('s.sold_at')} = ANY($2::date[])) x
      GROUP BY day`, [timezone, days])).rows;
  const key = (d) => String(d).slice(0, 10);
  let issued = 0;
  for (const [gateway, rows] of [['card', card], ['mobile_money', momo]]) {
    const byDay = new Map(rows.map((r) => [key(r.day), r]));
    for (const day of days) {
      const r = byDay.get(key(day)) || { gross: 0, refunds: 0, n: 0 };
      const fees = Math.round((r.gross * FEE_BPS[gateway]) / 10_000);
      const ins = await client.query(
        `INSERT INTO settlement_batches (tenant_id, gateway, business_date, gross_cents, refunds_cents, fees_cents, net_cents,
                                         transactions, payout_ref, settled_at)
         VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, ($2::date + 1 + time '09:00') AT TIME ZONE $9)
         ON CONFLICT DO NOTHING`,
        [gateway, key(day), r.gross, r.refunds, fees, r.gross + r.refunds - fees, r.n,
          `${gateway === 'card' ? 'ACQ' : 'MOMO'}-PAYOUT-${key(day).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`, timezone]);
      issued += ins.rowCount;
    }
  }
  return issued;
}

/**
 * The settlement report: each day and gateway, the statement next to what the
 * tills recorded for that method, and the difference.
 */
export async function settlementReport(client, from, to) {
  await closeSettlements(client);
  const { timezone } = (await client.query('SELECT timezone FROM tenants')).rows[0];
  const batches = (await client.query(
    `SELECT *, business_date::text AS business_date FROM settlement_batches WHERE business_date BETWEEN $1::date AND $2::date ORDER BY settlement_batches.business_date DESC, gateway`,
    [from, to])).rows;
  const recorded = (await client.query(
    `SELECT (s.sold_at AT TIME ZONE $3)::date::text AS day, p.method,
            coalesce(sum(p.amount_cents - p.change_cents), 0)::int AS net,
            count(*) FILTER (WHERE p.method = 'mobile_money' AND p.momo_request_id IS NULL AND p.amount_cents > 0)::int AS typed_in,
            coalesce(sum(p.amount_cents) FILTER (WHERE p.method = 'mobile_money' AND p.momo_request_id IS NULL AND p.amount_cents > 0), 0)::int AS typed_in_cents
       FROM payments p JOIN sales s ON s.id = p.sale_id
      WHERE p.method IN ('card', 'mobile_money') AND (s.sold_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
      GROUP BY 1, 2`, [from, to, timezone])).rows;
  const unsold = (await client.query(
    `SELECT (confirmed_at AT TIME ZONE $3)::date::text AS day, count(*)::int AS n, sum(amount_cents)::int AS cents
       FROM momo_requests WHERE status = 'successful' AND sale_id IS NULL
        AND (confirmed_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date GROUP BY 1`, [from, to, timezone])).rows;
  const key = (d) => String(d).slice(0, 10);
  return batches.map((b) => {
    const day = key(b.business_date);
    const rec = recorded.find((r) => key(r.day) === day && r.method === b.gateway);
    const nosale = b.gateway === 'mobile_money' ? unsold.find((u) => key(u.day) === day) : null;
    const statement = b.gross_cents + b.refunds_cents;
    const tills = rec?.net || 0;
    const reasons = [];
    if (rec?.typed_in) reasons.push(`${rec.typed_in} typed-in reference${rec.typed_in === 1 ? '' : 's'} not through the provider`);
    if (nosale) reasons.push(`${nosale.n} customer${nosale.n === 1 ? '' : 's'} charged with no sale`);
    return {
      business_date: day, gateway: b.gateway, transactions: b.transactions,
      statement_cents: statement, recorded_cents: tills, difference_cents: statement - tills,
      fees_cents: b.fees_cents, net_payout_cents: b.net_cents, payout_ref: b.payout_ref, settled_at: b.settled_at,
      status: statement === tills ? 'matched' : 'difference', reasons: reasons.join('; '),
    };
  });
}
