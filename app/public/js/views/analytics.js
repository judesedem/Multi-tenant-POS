// US-806: compare stores on the same metrics, and a basic forecast of sales,
// staffing and stock from previous periods.
import { api, download } from '../api.js';
import { state } from '../state.js';
import { esc, money, errorToast, localToday } from '../ui.js';
import { helpLink } from '../help.js';

const METRICS = [
  ['net_cents', 'Net sales', 'm'], ['transactions', 'Sales', 'n'], ['avg_basket_cents', 'Avg basket', 'm'],
  ['items_per_sale', 'Items / sale', 'n'], ['profit_cents', 'Gross profit', 'm'], ['margin_pct', 'Margin', '%'],
  ['refund_rate_pct', 'Refund rate', '%', true], ['customer_pct', 'Sales with customer', '%'],
  ['sales_per_shift_hour_cents', 'Sales / shift hour', 'm'],
];
const fmt = (v, kind) => (v == null ? '—' : kind === 'm' ? money(v) : kind === '%' ? `${v}%` : String(v));
const change = (pct, inverse = false) => {
  if (pct == null) return '<span class="muted small">new</span>';
  const good = inverse ? pct < 0 : pct > 0;
  return `<span class="small ${pct === 0 ? 'muted' : good ? 'text-ok' : 'text-danger'}">${pct > 0 ? '▲' : pct < 0 ? '▼' : ''} ${Math.abs(pct)}%</span>`;
};
const dayLabel = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });

export async function render(root) {
  const stores = state.me.stores;
  let from = localToday(-27);
  let to = localToday();
  let storeId = stores.length > 1 ? '' : stores[0]?.id || '';
  root.innerHTML = `
    <div class="row between"><div><a href="#/reports" class="muted small">← Reports</a><h1>Stores &amp; forecast ${helpLink('forecast', 'How the forecast works')}</h1></div></div>
    <section class="card" data-compare-card>
      <div class="row between"><h2>Compare stores</h2>
        <form class="row" data-range>
          <label class="field"><span>From</span><input type="date" name="from" value="${from}"></label>
          <label class="field"><span>To</span><input type="date" name="to" value="${to}"></label>
          <button class="btn" style="align-self:flex-end">Compare</button>
          <button class="btn" type="button" data-csv style="align-self:flex-end">CSV</button>
        </form></div>
      <div data-compare><div class="empty">Loading…</div></div>
    </section>
    <section class="card" style="margin-top:1rem">
      <div class="row between"><h2>Forecast</h2>
        <div class="row">
          <label class="field"><span>Store</span><select data-store>${stores.length > 1 ? '<option value="">All stores</option>' : ''}
            ${stores.map((s) => `<option value="${s.id}" ${s.id === storeId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
          <label class="field"><span>Days ahead</span><select data-days><option>7</option><option selected>14</option><option>28</option></select></label>
          <label class="field"><span>Sales one person serves / hour</span><input type="number" min="1" max="200" value="20" data-cap style="width:7rem"></label>
        </div></div>
      <div data-forecast><div class="empty">Loading…</div></div>
    </section>`;
  const $ = (s) => root.querySelector(s);

  async function compare() {
    try {
      const r = await api(`/reports/stores?from=${from}&to=${to}`);
      const max = Math.max(1, ...r.stores.map((s) => s.net_cents));
      $('[data-compare]').innerHTML = `
        <p class="muted small">${r.from} to ${r.to}, compared with ${r.previous.from} to ${r.previous.to}. Total ${money(r.total_net_cents)}.</p>
        <div class="table-wrap"><table class="compare">
          <thead><tr><th>#</th><th>Store</th><th>Share of sales</th>${METRICS.map(([, l]) => `<th class="num">${l}</th>`).join('')}</tr></thead>
          <tbody>${r.stores.map((s) => `<tr><td>${s.rank}</td><td><b>${esc(s.name)}</b><div class="muted small">${s.days_traded} days traded · ${s.shift_hours} shift h</div></td>
            <td style="min-width:140px"><div class="hbar" style="grid-template-columns:1fr auto;margin:0"><div class="track"><div class="fill" style="width:${(100 * s.net_cents) / max}%"></div></div>
              <span class="small">${s.share_pct}%</span></div></td>
            ${METRICS.map(([k, , kind, inverse]) => `<td class="num nowrap">${fmt(s[k], kind)}<br>${change(s.change_pct[k], inverse)}</td>`).join('')}</tr>`).join('')}
          </tbody></table></div>
        <p class="muted small">Arrows compare with the previous period of the same length. Refund rate falling is shown as good.</p>`;
    } catch (err) {
      errorToast(err);
    }
  }

  async function forecast() {
    try {
      const q = new URLSearchParams({ days: $('[data-days]').value, per_staff_hour: $('[data-cap]').value });
      if (storeId) q.set('store_id', storeId);
      const f = await api(`/reports/forecast?${q}`);
      const acc = f.accuracy?.accuracy_pct;
      $('[data-forecast]').innerHTML = `
        <div class="kpis">
          <div class="kpi"><div class="label">Forecast, next ${f.horizon} days</div><div class="value">${money(f.total_net_cents)}</div></div>
          <div class="kpi"><div class="label">Trend applied</div><div class="value">${f.trend_pct > 0 ? '+' : ''}${f.trend_pct}%</div><div class="muted small">last 4 weeks vs the 4 before, half-weighted</div></div>
          <div class="kpi"><div class="label">Accuracy last week</div><div class="value">${acc == null ? '—' : `${acc}%`}</div><div class="muted small">forecast vs actual, days with sales</div></div>
        </div>
        <div class="chart" data-chart></div>
        <p class="muted small">${esc(f.method)}. The shaded band is the usual spread for that weekday.</p>
        <h3>Staffing guide</h3>
        ${staffing(f)}
        ${storeId ? `<h3>Stock cover</h3>${stock(f)}` : '<p class="muted small">Choose a store to see which products will run out.</p>'}
        <details><summary>Forecast by day</summary><div class="table-wrap"><table><thead><tr><th>Day</th><th class="num">Net sales</th><th class="num">Likely range</th><th class="num">Sales</th></tr></thead>
          <tbody>${f.days.map((d) => `<tr><td>${dayLabel(d.day)}</td><td class="num">${money(d.net_cents)}</td>
            <td class="num muted">${money(d.low_cents)}–${money(d.high_cents)}</td><td class="num">${d.transactions}</td></tr>`).join('')}</tbody></table></div></details>`;
      chart($('[data-chart]'), f);
    } catch (err) {
      errorToast(err);
    }
  }

  $('[data-range]').addEventListener('submit', (e) => {
    e.preventDefault();
    from = e.target.from.value;
    to = e.target.to.value;
    compare();
  });
  $('[data-csv]').addEventListener('click', () => download(`/reports/stores?from=${from}&to=${to}&format=csv`, `store-comparison-${from}-to-${to}.csv`).catch(errorToast));
  $('[data-store]').addEventListener('change', (e) => { storeId = e.target.value; forecast(); });
  $('[data-days]').addEventListener('change', forecast);
  $('[data-cap]').addEventListener('change', forecast);
  await Promise.all([compare(), forecast()]);
}

function staffing(f) {
  const hours = [...new Set(f.staffing.flatMap((g) => g.hours.map((h) => h.hour)))].sort((a, b) => a - b);
  if (!hours.length) return '<div class="empty">Not enough sales history yet.</div>';
  const max = Math.max(1, ...f.staffing.flatMap((g) => g.hours.map((h) => h.expected_transactions)));
  // Monday first.
  const order = [1, 2, 3, 4, 5, 6, 0].map((w) => f.staffing.find((g) => g.weekday === w));
  return `<div class="table-wrap"><table class="heat">
    <thead><tr><th>Day</th>${hours.map((h) => `<th class="num">${String(h).padStart(2, '0')}</th>`).join('')}<th class="num">Staff hours</th></tr></thead>
    <tbody>${order.map((g) => `<tr><td>${g.name.slice(0, 3)}</td>${hours.map((h) => {
      const c = g.hours.find((x) => x.hour === h);
      return c ? `<td class="num" style="--a:${(0.12 + 0.6 * (c.expected_transactions / max)).toFixed(2)}" title="${g.name} ${h}:00: about ${c.expected_transactions} sales, ${c.staff} on the till">${c.staff}</td>`
        : '<td class="num muted">·</td>';
    }).join('')}<td class="num"><b>${g.staff_hours}</b></td></tr>`).join('')}</tbody></table></div>
    <p class="muted small">People needed on the tills each hour, at ${f.per_staff_hour} sales per person per hour. Darker cells are busier; hover for expected sales.</p>`;
}

function stock(f) {
  const rows = f.stock.slice(0, 15);
  if (!rows.length) return '<div class="empty">No stocked products sold here in the last 28 days.</div>';
  return `<div class="table-wrap"><table><thead><tr><th>Product</th><th class="num">On hand</th><th class="num">Incoming</th><th class="num">Sells / day</th>
    <th class="num">Days of cover</th><th class="num">Needed for ${f.horizon} days</th><th class="num">Suggested order</th></tr></thead>
    <tbody>${rows.map((p) => `<tr><td>${esc(p.variant_name ? `${p.name} (${p.variant_name})` : p.name)}</td><td class="num">${p.qty}</td>
      <td class="num muted">${p.incoming || ''}</td><td class="num">${p.daily_rate}</td>
      <td class="num">${p.runs_out ? `<span class="badge warn">${p.days_of_cover}</span>` : p.days_of_cover ?? '—'}</td>
      <td class="num">${p.forecast_units}</td><td class="num">${p.suggested_order ? `<b>${p.suggested_order}</b>` : '—'}</td></tr>`).join('')}</tbody></table></div>
    <p class="muted small">Ordered by days of cover. Suggested orders cover the forecast and keep stock above the reorder point. <a href="#/purchasing">Purchase orders</a></p>`;
}

/** Actual (solid) then forecast (dashed) with its likely range, crosshair tooltip. */
function chart(el, f) {
  const pts = [...f.history.map((d) => ({ day: d.day, v: d.net_cents, actual: true })),
    ...f.days.map((d) => ({ day: d.day, v: d.net_cents, lo: d.low_cents, hi: d.high_cents, actual: false }))];
  const W = 900;
  const H = 240;
  const pad = { l: 64, r: 12, t: 12, b: 26 };
  const max = Math.max(100, ...pts.map((p) => p.hi ?? p.v));
  const raw = max / 4;
  const p10 = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p10).find((s) => raw <= s);
  const top = Math.ceil(max / step) * step;
  const x = (i) => pad.l + (i * (W - pad.l - pad.r)) / (pts.length - 1);
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / top);
  const split = f.history.length - 1;
  const path = (from, to) => pts.slice(from, to + 1).map((p, j) => `${j ? 'L' : 'M'}${x(from + j).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  const fc = pts.slice(split + 1);
  const band = fc.length ? `M${fc.map((p, j) => `${x(split + 1 + j).toFixed(1)},${y(p.hi).toFixed(1)}`).join('L')}`
    + `L${[...fc].reverse().map((p, j) => `${x(pts.length - 1 - j).toFixed(1)},${y(p.lo).toFixed(1)}`).join('L')}Z` : '';
  const ticks = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  const every = Math.max(1, Math.ceil(pts.length / 9));
  el.innerHTML = `<div class="legend small"><span class="key solid"></span> Actual <span class="key dashed"></span> Forecast <span class="key band"></span> Likely range</div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Net sales per day: the last ${f.history.length} days actual, then a ${f.horizon}-day forecast">
    ${ticks.map((v) => `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">${esc(money(v).replace(/\.00$/, ''))}</text>`).join('')}
    ${pts.map((p, i) => (i % every === 0 ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${esc(dayLabel(p.day).replace(/^\w+,? /, ''))}</text>` : '')).join('')}
    <line class="axis" x1="${pad.l}" x2="${W - pad.r}" y1="${H - pad.b}" y2="${H - pad.b}"/>
    <line class="today" x1="${x(split + 0.5)}" x2="${x(split + 0.5)}" y1="${pad.t}" y2="${H - pad.b}"/>
    <text x="${x(split + 0.5) + 4}" y="${pad.t + 10}">today</text>
    <path class="band" d="${band}"/>
    <path class="line" d="${path(0, split)}"/>
    <path class="line forecast" d="${path(split, pts.length - 1)}"/>
    <line class="crosshair hidden" data-cross y1="${pad.t}" y2="${H - pad.b}"/>
    <circle class="dot hidden" data-dot r="4"/>
    <rect class="hit" x="${pad.l}" y="${pad.t}" width="${W - pad.l - pad.r}" height="${H - pad.t - pad.b}"/>
  </svg><div class="tooltip hidden" data-tip></div>`;
  const svg = el.querySelector('svg');
  const tip = el.querySelector('[data-tip]');
  const cross = el.querySelector('[data-cross]');
  const dot = el.querySelector('[data-dot]');
  svg.addEventListener('mousemove', (e) => {
    const box = svg.getBoundingClientRect();
    const scale = box.width / W;
    const i = Math.max(0, Math.min(pts.length - 1, Math.round((((e.clientX - box.left) / scale - pad.l) / (W - pad.l - pad.r)) * (pts.length - 1))));
    const p = pts[i];
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i));
    dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(p.v));
    tip.innerHTML = `<b>${esc(dayLabel(p.day))}</b><br>${p.actual ? 'Actual' : 'Forecast'} ${esc(money(p.v))}${p.actual ? '' : `<br>Likely ${esc(money(p.lo))}–${esc(money(p.hi))}`}`;
    tip.style.left = `${x(i) * scale}px`;
    tip.style.top = `${y(p.v) * scale}px`;
    [tip, cross, dot].forEach((n) => n.classList.remove('hidden'));
  });
  svg.addEventListener('mouseleave', () => [tip, cross, dot].forEach((n) => n.classList.add('hidden')));
}
