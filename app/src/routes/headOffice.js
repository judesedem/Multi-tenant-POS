// US-1401: the head-office view. Today in every store the person may see,
// side by side and added up, compared with the same time last week; or one
// store in detail. Row-level security limits it to the member's stores.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { notFound, tx, uuid } from '../http.js';

const router = Router();
router.use(requirePermission('reports.view'));

const pct = (a, b) => (b ? Math.round((1000 * (a - b)) / Math.abs(b)) / 10 : null);

router.get('/', async (req, res) => {
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  const out = await tx(req, async (c) => {
    const stores = (await c.query(
      'SELECT id, name FROM stores WHERE active AND ($1::uuid[] IS NULL OR id = ANY ($1)) ORDER BY created_at', [req.auth.storeIds])).rows;
    if (storeId && !stores.some((s) => s.id === storeId)) throw notFound('Store not found');
    // Today so far, and last week's same weekday up to the same local time.
    const perStore = (await c.query(
      `WITH t AS (SELECT timezone, (now() AT TIME ZONE timezone) AS local_now FROM tenants)
       SELECT s.store_id,
              coalesce(sum(s.total_cents) FILTER (WHERE (s.sold_at AT TIME ZONE t.timezone)::date = t.local_now::date), 0)::bigint AS net_cents,
              count(*) FILTER (WHERE s.kind = 'sale' AND (s.sold_at AT TIME ZONE t.timezone)::date = t.local_now::date)::int AS transactions,
              coalesce(sum(s.total_cents) FILTER (WHERE s.kind = 'sale' AND (s.sold_at AT TIME ZONE t.timezone)::date = t.local_now::date), 0)::bigint AS sales_cents,
              coalesce(sum(s.total_cents) FILTER (WHERE (s.sold_at AT TIME ZONE t.timezone)::date = t.local_now::date - 7
                                                     AND (s.sold_at AT TIME ZONE t.timezone)::time <= t.local_now::time), 0)::bigint AS last_week_cents,
              max(s.sold_at) AS last_sale_at
         FROM sales s CROSS JOIN t
        WHERE s.sold_at > now() - interval '9 days'
        GROUP BY s.store_id`)).rows;
    const live = (await c.query(
      `SELECT r.store_id, count(*) FILTER (WHERE r.active)::int AS registers,
              count(*) FILTER (WHERE r.active AND r.last_seen_at > now() - interval '5 minutes')::int AS online,
              count(sh.id)::int AS open_shifts, coalesce(sum(r.queued_sales), 0)::int AS queued_sales
         FROM registers r LEFT JOIN shifts sh ON sh.register_id = r.id AND sh.closed_at IS NULL
        GROUP BY r.store_id`)).rows;
    const low = (await c.query(
      `SELECT sl.store_id, count(*)::int AS low_stock FROM stock_levels sl JOIN products p ON p.id = sl.product_id
        WHERE p.active AND p.track_stock AND p.reorder_point IS NOT NULL AND sl.qty <= p.reorder_point GROUP BY sl.store_id`)).rows;
    const by = (rows) => new Map(rows.map((r) => [r.store_id, r]));
    const [ps, lv, lo] = [by(perStore), by(live), by(low)];
    const cards = stores.map((s) => {
      const p = ps.get(s.id) || {};
      const l = lv.get(s.id) || {};
      const net = Number(p.net_cents || 0);
      const tr = p.transactions || 0;
      return { store_id: s.id, name: s.name, net_cents: net, transactions: tr,
        avg_basket_cents: tr ? Math.round(Number(p.sales_cents) / tr) : 0,
        last_week_cents: Number(p.last_week_cents || 0), change_pct: pct(net, Number(p.last_week_cents || 0)),
        last_sale_at: p.last_sale_at || null, registers: l.registers || 0, registers_online: l.online || 0,
        open_shifts: l.open_shifts || 0, queued_sales: l.queued_sales || 0, low_stock: lo.get(s.id)?.low_stock || 0 };
    });
    const total = cards.reduce((t, x) => ({ net_cents: t.net_cents + x.net_cents, transactions: t.transactions + x.transactions,
      last_week_cents: t.last_week_cents + x.last_week_cents, open_shifts: t.open_shifts + x.open_shifts, low_stock: t.low_stock + x.low_stock }),
    { net_cents: 0, transactions: 0, last_week_cents: 0, open_shifts: 0, low_stock: 0 });
    total.avg_basket_cents = total.transactions ? Math.round(cards.reduce((t, x) => t + x.avg_basket_cents * x.transactions, 0) / total.transactions) : 0;
    total.change_pct = pct(total.net_cents, total.last_week_cents);

    // Hour by hour, today against the same weekday last week, for the chosen scope.
    const hourly = (await c.query(
      `WITH t AS (SELECT timezone, (now() AT TIME ZONE timezone) AS local_now FROM tenants)
       SELECT h AS hour,
              coalesce(sum(s.total_cents) FILTER (WHERE (s.sold_at AT TIME ZONE t.timezone)::date = t.local_now::date), 0)::bigint AS today_cents,
              coalesce(sum(s.total_cents) FILTER (WHERE (s.sold_at AT TIME ZONE t.timezone)::date = t.local_now::date - 7), 0)::bigint AS last_week_cents
         FROM t CROSS JOIN generate_series(0, 23) h
         LEFT JOIN sales s ON extract(hour FROM s.sold_at AT TIME ZONE t.timezone) = h AND s.sold_at > now() - interval '9 days'
                           AND ($1::uuid IS NULL OR s.store_id = $1)
        GROUP BY h ORDER BY h`, [storeId])).rows.map((r) => ({ hour: r.hour, today_cents: Number(r.today_cents), last_week_cents: Number(r.last_week_cents) }));
    const top = (await c.query(
      `SELECT l.name, sum(l.qty)::int AS qty, sum(l.total_cents)::bigint AS net_cents
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
        WHERE (s.sold_at AT TIME ZONE t.timezone)::date = (now() AT TIME ZONE t.timezone)::date AND ($1::uuid IS NULL OR s.store_id = $1)
        GROUP BY l.name ORDER BY 3 DESC LIMIT 8`, [storeId])).rows.map((r) => ({ ...r, net_cents: Number(r.net_cents) }));
    const lowItems = storeId ? (await c.query(
      `SELECT p.name, p.variant_name, sl.qty, p.reorder_point FROM stock_levels sl JOIN products p ON p.id = sl.product_id
        WHERE sl.store_id = $1 AND p.active AND p.track_stock AND p.reorder_point IS NOT NULL AND sl.qty <= p.reorder_point
        ORDER BY sl.qty - p.reorder_point, p.name LIMIT 10`, [storeId])).rows : [];
    const scope = storeId ? cards.find((x) => x.store_id === storeId) : total;
    return { scope: storeId ? 'store' : 'all', store_id: storeId, limited: Boolean(req.auth.storeIds), stores: cards, total, summary: scope,
      hourly, top_products: top, low_stock_items: lowItems, generated_at: new Date().toISOString() };
  });
  res.json(out);
});

export default router;
