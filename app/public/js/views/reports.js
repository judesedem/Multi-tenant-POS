// Dashboard and reports (US-801, US-802, US-803, US-804).
import { api, download } from '../api.js';
import { state, can } from '../state.js';
import { esc, money, localToday, errorToast, methodName } from '../ui.js';

export async function render(root) {
  const stores = state.me.stores;
  root.innerHTML = `
    <div class="row between">
      <h1>Reports</h1>
      <a class="btn" href="#/registers">Register status</a>
      ${stores.length > 1 ? `<label class="row small">Store <select data-store style="width:auto"><option value="">All stores</option>
        ${stores.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>` : ''}
    </div>
    <div data-dash><div class="empty">Loading…</div></div>
    <div class="card" style="margin-top:1rem">
      <h2>Sales report</h2>
      <form class="row" data-f>
        <label class="field"><span>From</span><input type="date" name="from" value="${localToday(-29)}"></label>
        <label class="field"><span>To</span><input type="date" name="to" value="${localToday()}"></label>
        <label class="field"><span>Report</span><select name="group">
          <option value="product">Sales and profit by product</option><option value="category">Sales and profit by category</option>
          <option value="cashier">Sales by cashier</option><option value="store">Sales by store</option>
          <option value="day">Sales by day</option><option value="payment">Payments by method</option>
          <option value="tax">Tax report</option></select></label>
        <button class="btn primary" style="align-self:flex-end">Run</button>
        <button class="btn" type="button" data-csv style="align-self:flex-end">Download CSV</button>
      </form>
      <div data-report style="margin-top:1rem"></div>
    </div>
    <div class="card" style="margin-top:1rem" data-settle-card></div>
    <div class="card" style="margin-top:1rem" data-momo-card></div>`;
  const $ = (s) => root.querySelector(s);
  const storeId = () => $('[data-store]')?.value || '';

  async function dash() {
    const d = await api(`/reports/dashboard${storeId() ? `?store_id=${storeId()}` : ''}`);
    const delta = (now, then, fmt) => {
      if (!then) return '<span class="delta">No sales by this time yesterday</span>';
      const pct = Math.round(((now - then) / Math.abs(then)) * 100);
      return `<span class="delta">${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct)}% vs ${fmt(then)} by this time yesterday</span>`;
    };
    const maxTop = Math.max(1, ...d.top.map((t) => t.net_cents));
    const maxTender = Math.max(1, ...d.tenders.map((t) => t.net_cents));
    $('[data-dash]').innerHTML = `
      <div class="kpis">
        <div class="kpi"><div class="label">Net sales today</div><div class="value">${money(d.today.net_sales_cents)}</div>
          ${delta(d.today.net_sales_cents, d.yesterday.net_sales_cents, money)}</div>
        <div class="kpi"><div class="label">Transactions</div><div class="value">${d.today.transactions}</div>
          ${delta(d.today.transactions, d.yesterday.transactions, (x) => x)}</div>
        <div class="kpi"><div class="label">Average basket</div><div class="value">${money(d.today.avg_basket_cents)}</div></div>
        <div class="kpi"><div class="label">Refunds today</div><div class="value">${money(d.today.refunds_cents)}</div>
          <span class="delta">Discounts given: ${money(d.today.discounts_cents)}</span></div>
      </div>
      <div class="card">
        <div class="row between"><h2>Net sales, last 30 days</h2><button class="btn sm" data-toggle>Show table</button></div>
        <div class="chart" data-chart></div>
        <div class="hidden" data-chart-table></div>
      </div>
      <div class="grid-2" style="margin-top:1rem">
        <div class="card"><h2>Top products, last 7 days</h2>
          ${d.top.length ? d.top.map((t) => `<div class="hbar"><span class="lbl" title="${esc(t.name)}">${esc(t.name)}</span>
            <span class="track"><span class="fill" style="display:block;width:${(t.net_cents / maxTop) * 100}%"></span></span>
            <span class="num small">${money(t.net_cents)} · ${t.qty} sold</span></div>`).join('') : '<p class="muted">No sales yet.</p>'}</div>
        <div class="card"><h2>Payments today</h2>
          ${d.tenders.length ? d.tenders.map((t) => `<div class="hbar"><span class="lbl">${methodName(t.method)}</span>
            <span class="track"><span class="fill" style="display:block;width:${(Math.max(0, t.net_cents) / maxTender) * 100}%"></span></span>
            <span class="num small">${money(t.net_cents)}</span></div>`).join('') : '<p class="muted">No payments yet today.</p>'}</div>
      </div>
      ${d.low_stock_count ? `<div class="card" style="margin-top:1rem">
        <div class="row between"><h2><span aria-hidden="true">⚠</span> Low stock: ${d.low_stock_count} item${d.low_stock_count === 1 ? '' : 's'} at or below reorder point</h2>
          ${can('inventory.manage') ? '<a class="btn sm" href="#/inventory/low">Open inventory</a>' : ''}</div>
        <div class="table-wrap"><table><thead><tr><th>Product</th>${stores.length > 1 ? '<th>Store</th>' : ''}
          <th class="num">On hand</th><th class="num">Reorder at</th><th class="num">Suggested order</th></tr></thead>
        <tbody>${d.low_stock.map((r) => `<tr><td>${esc(r.name)}${r.variant_name ? ` <span class="badge">${esc(r.variant_name)}</span>` : ''}</td>
          ${stores.length > 1 ? `<td>${esc(r.store_name)}</td>` : ''}
          <td class="num">${r.qty <= 0 ? `<span class="badge danger">Out · ${r.qty}</span>` : `<span class="badge warn">Low · ${r.qty}</span>`}</td>
          <td class="num muted">${r.reorder_point}</td><td class="num">${r.reorder_qty ?? '—'}</td></tr>`).join('')}</tbody></table></div>
        ${d.low_stock_count > d.low_stock.length ? `<p class="muted small">Showing the ${d.low_stock.length} most urgent.</p>` : ''}
      </div>` : ''}`;
    barChart($('[data-chart]'), d.daily);
    $('[data-chart-table]').innerHTML = `<div class="table-wrap"><table><thead><tr><th>Day</th><th class="num">Transactions</th><th class="num">Net sales</th></tr></thead>
      <tbody>${d.daily.map((r) => `<tr><td>${esc(r.day.slice(0, 10))}</td><td class="num">${r.transactions}</td><td class="num">${money(r.net_cents)}</td></tr>`).join('')}</tbody></table></div>`;
    $('[data-toggle]').addEventListener('click', (e) => {
      const showTable = $('[data-chart]').classList.toggle('hidden');
      $('[data-chart-table]').classList.toggle('hidden', !showTable);
      e.target.textContent = showTable ? 'Show chart' : 'Show table';
    });
  }

  function reportPath(format = '') {
    const f = new FormData($('[data-f]'));
    const group = f.get('group');
    const qs = new URLSearchParams({ from: f.get('from'), to: f.get('to'), ...(storeId() ? { store_id: storeId() } : {}), ...(format ? { format } : {}) });
    return group === 'tax' ? `/reports/tax?${qs}` : `/reports/sales?group=${group}&${qs}`;
  }

  async function report() {
    const rows = await api(reportPath());
    const el = $('[data-report]');
    if (!rows.length) { el.innerHTML = '<div class="empty">No sales in this period.</div>'; return; }
    const moneyCols = (k) => k.endsWith('_cents');
    const cols = Object.keys(rows[0]);
    const label = (k) => k.replace(/_cents$/, '').replace(/_pct$/, ' %').replace(/_/g, ' ');
    const totals = {};
    for (const c of cols) if (moneyCols(c) || ['qty', 'transactions', 'refunds'].includes(c)) totals[c] = rows.reduce((s, r) => s + (Number(r[c]) || 0), 0);
    el.innerHTML = `<div class="table-wrap"><table>
      <thead><tr>${cols.map((c) => `<th class="${c === 'label' ? '' : 'num'}">${esc(c === 'label' ? 'Name' : label(c))}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td class="${c === 'label' ? '' : 'num'}">${
        moneyCols(c) ? money(r[c]) : typeof r[c] === 'boolean' ? (r[c] ? 'yes' : 'no') : esc(c === 'label' ? String(r[c]).replace('mobile_money', 'mobile money') : r[c])}</td>`).join('')}</tr>`).join('')}
        <tr>${cols.map((c, i) => `<td class="${i ? 'num' : ''}"><b>${i === 0 ? 'Total' : c in totals ? (moneyCols(c) ? money(totals[c]) : totals[c]) : ''}</b></td>`).join('')}</tr>
      </tbody></table></div>`;
  }

  $('[data-f]').addEventListener('submit', (e) => { e.preventDefault(); report().catch(errorToast); });
  $('[data-csv]').addEventListener('click', () => {
    const f = new FormData($('[data-f]'));
    download(reportPath('csv'), `${f.get('group')}-${f.get('from')}-to-${f.get('to')}.csv`).catch(errorToast);
  });
  $('[data-store]')?.addEventListener('change', () => { dash().catch(errorToast); report().catch(errorToast); });
  await dash();
  await report();
  await settlements($('[data-settle-card]'));
  await momoReconciliation($('[data-momo-card]'));
}

// US-507: what each gateway paid out per day, against what the tills recorded.
async function settlements(el) {
  el.innerHTML = `<div class="row between"><h2>Daily settlements</h2>
      <form class="row" data-sf>
        <label class="field"><span>From</span><input type="date" name="from" value="${localToday(-13)}"></label>
        <label class="field"><span>To</span><input type="date" name="to" value="${localToday(-1)}"></label>
        <button class="btn" style="align-self:flex-end">Show</button>
        <button class="btn" type="button" data-scsv style="align-self:flex-end">Download CSV</button></form></div>
    <p class="muted small">Each closed day, the card acquirer and the mobile money provider pay out what they collected, less fees
      (card 2.5%, mobile money 1%). A difference means the statement and the tills disagree; the reason column says why.</p>
    <div data-sbody></div>`;
  const f = el.querySelector('[data-sf]');
  const path = (fmt = '') => `/reports/settlements?from=${f.from.value}&to=${f.to.value}${fmt ? `&format=${fmt}` : ''}`;
  const draw = async () => {
    const rows = await api(path());
    const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
    const diffs = rows.filter((r) => r.status !== 'matched').length;
    el.querySelector('[data-sbody]').innerHTML = rows.length ? `
      <div class="kpis">
        <div class="kpi"><div class="label">Paid out</div><div class="value">${money(sum('net_payout_cents'))}</div></div>
        <div class="kpi"><div class="label">Gateway fees</div><div class="value">${money(sum('fees_cents'))}</div></div>
        <div class="kpi"><div class="label">Days with a difference</div><div class="value ${diffs ? 'text-warn' : ''}">${diffs}</div></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Day</th><th>Gateway</th><th class="num">Txns</th><th class="num">Statement</th><th class="num">Tills</th>
          <th class="num">Difference</th><th class="num">Fees</th><th class="num">Paid out</th><th>Payout ref</th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td class="nowrap">${esc(r.business_date)}</td><td>${esc(methodName(r.gateway))}</td><td class="num">${r.transactions}</td>
          <td class="num">${money(r.statement_cents)}</td><td class="num">${money(r.recorded_cents)}</td>
          <td class="num">${r.difference_cents ? `<span class="badge warn">${money(r.difference_cents)}</span><div class="muted small">${esc(r.reasons)}</div>`
            : '<span class="badge ok">matched</span>'}</td>
          <td class="num">${money(r.fees_cents)}</td><td class="num"><b>${money(r.net_payout_cents)}</b></td>
          <td><code class="small">${esc(r.payout_ref)}</code></td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">No closed days in this period.</div>';
  };
  f.addEventListener('submit', (e) => { e.preventDefault(); draw().catch(errorToast); });
  el.querySelector('[data-scsv]').addEventListener('click', () =>
    download(path('csv'), `settlements-${f.from.value}-to-${f.to.value}.csv`).catch(errorToast));
  await draw();
}

// US-503: every mobile money request and what became of it.
const OUTCOME = { matched: ['Matched to sale', 'ok'], paid_no_sale: ['Paid, no sale', 'danger'], pending: ['Waiting', 'warn'],
  failed: ['Declined', ''], expired: ['Expired', ''] };
async function momoReconciliation(el) {
  const draw = async (from, to) => {
    const d = await api(`/momo/reconciliation?from=${from}&to=${to}`);
    const t = d.totals;
    el.querySelector('[data-momo-body]').innerHTML = `
      <div class="kpis">
        <div class="kpi"><div class="label">Confirmed and matched</div><div class="value">${money(t.matched_cents)}</div><div class="delta">${t.matched} payments</div></div>
        <div class="kpi"><div class="label">Paid but no sale</div><div class="value ${t.paid_no_sale ? 'text-danger' : ''}">${money(t.paid_no_sale_cents)}</div>
          <div class="delta">${t.paid_no_sale ? 'Customer was charged: complete the sale or refund them' : 'None'}</div></div>
        <div class="kpi"><div class="label">Typed-in references</div><div class="value">${money(t.manual_cents)}</div><div class="delta">${t.manual} payments to check against the statement</div></div>
        <div class="kpi"><div class="label">Declined / expired / waiting</div><div class="value">${t.failed} / ${t.expired} / ${t.pending}</div></div>
      </div>
      ${d.requests.length ? `<div class="table-wrap"><table>
        <thead><tr><th>When</th><th>Reference</th><th>Network</th><th>Phone</th><th class="num">Amount</th><th>Status</th><th>Receipt</th><th>Cashier</th></tr></thead>
        <tbody>${d.requests.map((r) => `<tr><td class="nowrap">${esc(new Date(r.created_at).toLocaleString())}</td>
          <td><code>${esc(r.provider_ref)}</code></td><td>${esc(r.network)}</td><td>${esc(r.phone)}</td>
          <td class="num">${money(r.amount_cents)}</td>
          <td><span class="badge ${OUTCOME[r.outcome][1]}">${OUTCOME[r.outcome][0]}</span>${r.failure_reason ? `<div class="muted small">${esc(r.failure_reason)}</div>` : ''}</td>
          <td>${esc(r.receipt_no || '')}</td><td>${esc(r.cashier_name || '')}</td></tr>`).join('')}</tbody></table></div>`
        : '<div class="empty">No mobile money requests in this period.</div>'}`;
  };
  el.innerHTML = `<div class="row between"><h2>Mobile money reconciliation</h2>
      <form class="row" data-mf>
        <label class="field"><span>From</span><input type="date" name="from" value="${localToday(-6)}"></label>
        <label class="field"><span>To</span><input type="date" name="to" value="${localToday()}"></label>
        <button class="btn" style="align-self:flex-end">Show</button>
        <button class="btn" type="button" data-check style="align-self:flex-end" title="Ask the provider about payments still waiting">Check with provider</button>
      </form></div>
    <div data-momo-body style="margin-top:1rem"></div>`;
  const f = el.querySelector('[data-mf]');
  const run = () => draw(f.from.value, f.to.value).catch(errorToast);
  f.addEventListener('submit', (e) => { e.preventDefault(); run(); });
  el.querySelector('[data-check]').addEventListener('click', async () => {
    try { await api('/momo/reconcile', { method: 'POST' }); run(); } catch (err) { errorToast(err); }
  });
  await draw(f.from.value, f.to.value);
}

/** Single-series bar chart with a hover tooltip; bars rounded only at the data end. */
function barChart(el, rows) {
  const W = 900;
  const H = 220;
  const pad = { l: 64, r: 8, t: 10, b: 26 };
  const max = Math.max(1, ...rows.map((r) => r.net_cents));
  const step = niceStep(max / 4);
  const top = Math.ceil(max / step) * step;
  const bw = (W - pad.l - pad.r) / rows.length;
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - Math.max(0, v) / top);
  const ticks = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  const barPath = (x, w, v) => {
    const y0 = H - pad.b;
    const y1 = y(v);
    const r = Math.min(4, (y0 - y1) / 2, w / 2);
    if (y0 - y1 < 0.5) return '';
    return `M${x},${y0}V${y1 + r}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 + r}V${y0}Z`;
  };
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart of net sales per day for the last 30 days">
    ${ticks.map((v) => `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">${esc(compact(v))}</text>`).join('')}
    ${rows.map((r, i) => {
      const x = pad.l + i * bw + 1;
      const w = Math.max(1, bw - 2);
      const d = r.day.slice(0, 10);
      return `<g data-i="${i}"><rect class="hit" x="${pad.l + i * bw}" y="${pad.t}" width="${bw}" height="${H - pad.t - pad.b}"/>
        <path class="bar" d="${barPath(x, w, r.net_cents)}"/>
        ${i % 5 === 4 || i === rows.length - 1 ? `<text x="${x + w / 2}" y="${H - 8}" text-anchor="middle">${esc(shortDate(d))}</text>` : ''}</g>`;
    }).join('')}
    <line class="axis" x1="${pad.l}" x2="${W - pad.r}" y1="${H - pad.b}" y2="${H - pad.b}"/>
  </svg><div class="tooltip hidden" data-tip></div>`;
  const tip = el.querySelector('[data-tip]');
  const svg = el.querySelector('svg');
  svg.addEventListener('mousemove', (e) => {
    const g = e.target.closest('[data-i]');
    if (!g) { tip.classList.add('hidden'); return; }
    const r = rows[Number(g.dataset.i)];
    const box = svg.getBoundingClientRect();
    const scale = box.width / W;
    const i = Number(g.dataset.i);
    tip.innerHTML = `<b>${esc(shortDate(r.day.slice(0, 10)))}</b><br>${money(r.net_cents)} · ${r.transactions} sales`;
    tip.style.left = `${(pad.l + (i + 0.5) * bw) * scale}px`;
    tip.style.top = `${y(r.net_cents) * scale}px`;
    tip.classList.remove('hidden');
  });
  svg.addEventListener('mouseleave', () => tip.classList.add('hidden'));
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * p) return m * p;
  return 10 * p;
}
function compact(cents) {
  return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(cents / 100);
}
function shortDate(iso) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}
