// US-1401: head-office view. All the stores you may see, live: today so far
// against the same time last week, tills online, open shifts and low stock;
// switch to one store for its detail. Refreshes every 30 seconds.
import { api } from '../api.js';
import { state } from '../state.js';
import { esc, money, errorToast, fmtDateTime } from '../ui.js';

const change = (p) => (p == null ? '<span class="muted small">no sales last week</span>'
  : `<span class="small ${p >= 0 ? 'text-ok' : 'text-danger'}">${p >= 0 ? '▲' : '▼'} ${Math.abs(p)}% vs last week</span>`);

export async function render(root) {
  let storeId = sessionStorage.getItem('headOfficeStore') || '';
  if (storeId && !state.me.stores.some((s) => s.id === storeId)) storeId = '';
  root.innerHTML = `<div class="row between"><h1>Head office</h1><span class="muted small" data-updated></span></div>
    <div class="chips" data-switch role="tablist" aria-label="Store"></div><div data-body><div class="empty">Loading…</div></div>`;
  const $ = (q) => root.querySelector(q);

  async function load() {
    try {
      const d = await api(`/head-office${storeId ? `?store_id=${storeId}` : ''}`);
      draw(d);
    } catch (err) {
      errorToast(err);
    }
  }

  function draw(d) {
    $('[data-switch]').innerHTML = `<button class="chip ${storeId ? '' : 'active'}" data-store="" role="tab" aria-selected="${!storeId}">All stores</button>
      ${d.stores.map((s) => `<button class="chip ${s.store_id === storeId ? 'active' : ''}" data-store="${s.store_id}" role="tab" aria-selected="${s.store_id === storeId}">${esc(s.name)}</button>`).join('')}`;
    $('[data-updated]').textContent = `Live · updated ${new Date(d.generated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
      + (d.limited ? ' · showing the stores you manage' : '');
    const s = d.summary;
    const maxNet = Math.max(1, ...d.stores.map((x) => x.net_cents));
    $('[data-body]').innerHTML = `
      <div class="kpis" style="margin-top:1rem">
        <div class="kpi"><div class="label">Net sales today</div><div class="value">${money(s.net_cents)}</div>${change(s.change_pct)}</div>
        <div class="kpi"><div class="label">Sales</div><div class="value">${s.transactions}</div></div>
        <div class="kpi"><div class="label">Average basket</div><div class="value">${money(s.avg_basket_cents)}</div></div>
        <div class="kpi"><div class="label">Open shifts</div><div class="value">${s.open_shifts}</div></div>
        <div class="kpi"><div class="label">Items low on stock</div><div class="value ${s.low_stock ? 'text-warn' : ''}">${s.low_stock}</div></div>
      </div>
      ${storeId ? '' : `<h2>Stores</h2><div class="table-wrap"><table>
        <thead><tr><th>Store</th><th>Today</th><th class="num">Sales</th><th class="num">Avg basket</th><th class="num">Tills online</th>
          <th class="num">Open shifts</th><th class="num">Low stock</th><th>Last sale</th></tr></thead>
        <tbody>${d.stores.map((x) => `<tr class="clickable" data-store="${x.store_id}"><td><b>${esc(x.name)}</b></td>
          <td style="min-width:200px"><div class="hbar" style="grid-template-columns:1fr auto;margin:0"><div class="track"><div class="fill" style="width:${(100 * x.net_cents) / maxNet}%"></div></div>
            <span class="small">${money(x.net_cents)}</span></div>${change(x.change_pct)}</td>
          <td class="num">${x.transactions}</td><td class="num">${money(x.avg_basket_cents)}</td>
          <td class="num ${x.registers && x.registers_online < x.registers ? 'text-warn' : ''}">${x.registers_online} / ${x.registers}${x.queued_sales ? `<div class="small muted">${x.queued_sales} queued</div>` : ''}</td>
          <td class="num">${x.open_shifts}</td><td class="num ${x.low_stock ? 'text-warn' : ''}">${x.low_stock}</td>
          <td class="nowrap small">${fmtDateTime(x.last_sale_at) || '—'}</td></tr>`).join('')}
          <tr><td><b>All stores</b></td><td><b>${money(d.total.net_cents)}</b><br>${change(d.total.change_pct)}</td><td class="num"><b>${d.total.transactions}</b></td>
            <td class="num">${money(d.total.avg_basket_cents)}</td><td></td><td class="num">${d.total.open_shifts}</td><td class="num">${d.total.low_stock}</td><td></td></tr>
        </tbody></table></div>`}
      <div class="grid-2" style="margin-top:1rem">
        <section class="card"><h2>Hour by hour</h2>${hourlyChart(d.hourly)}</section>
        <section class="card"><h2>Top sellers today</h2>${d.top_products.length ? d.top_products.map((p) => `<div class="hbar"><span class="lbl">${esc(p.name)}</span>
          <div class="track"><div class="fill" style="width:${(100 * p.net_cents) / Math.max(1, d.top_products[0].net_cents)}%"></div></div><span class="small">${money(p.net_cents)} · ${p.qty}</span></div>`).join('')
          : '<div class="empty">No sales yet today.</div>'}
          ${storeId && d.low_stock_items.length ? `<h3>Low on stock</h3><ul class="small">${d.low_stock_items.map((i) => `<li>${esc(i.variant_name ? `${i.name} (${i.variant_name})` : i.name)}: ${i.qty} left (reorder at ${i.reorder_point})</li>`).join('')}</ul>
            <a href="#/inventory/low" class="small">Open inventory</a>` : ''}</section>
      </div>`;
  }

  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-store]');
    if (!b) return;
    storeId = b.dataset.store;
    sessionStorage.setItem('headOfficeStore', storeId);
    load();
  });
  // Live: refresh while this page is open.
  const timer = setInterval(() => { if (!root.isConnected) clearInterval(timer); else if (!document.hidden) load(); }, 30_000);
  await load();
}

/** Today (bars) against the same weekday last week (outline), per hour with sales. */
function hourlyChart(rows) {
  const used = rows.filter((r) => r.today_cents || r.last_week_cents);
  if (!used.length) return '<div class="empty">No sales yet today.</div>';
  const first = used[0].hour;
  const last = used.at(-1).hour;
  const hrs = rows.filter((r) => r.hour >= first && r.hour <= last);
  const max = Math.max(1, ...hrs.flatMap((r) => [r.today_cents, r.last_week_cents]));
  const W = 600; const H = 200; const pad = { l: 8, r: 8, t: 8, b: 22 };
  const bw = (W - pad.l - pad.r) / hrs.length;
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  return `<div class="legend small"><span class="key band" style="opacity:1"></span> Today <span class="key"></span> Same day last week</div>
    <div class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Sales per hour today compared with the same day last week">
    ${hrs.map((r, i) => `<g><title>${String(r.hour).padStart(2, '0')}:00 today ${money(r.today_cents)}, last week ${money(r.last_week_cents)}</title>
      <rect class="bar" x="${pad.l + i * bw + 2}" y="${y(r.today_cents)}" width="${Math.max(1, bw - 4)}" height="${H - pad.b - y(r.today_cents)}" rx="2"/>
      <line class="line" x1="${pad.l + i * bw + 2}" x2="${pad.l + (i + 1) * bw - 2}" y1="${y(r.last_week_cents)}" y2="${y(r.last_week_cents)}"/>
      <text x="${pad.l + i * bw + bw / 2}" y="${H - 6}" text-anchor="middle">${String(r.hour).padStart(2, '0')}</text></g>`).join('')}
    <line class="axis" x1="${pad.l}" x2="${W - pad.r}" y1="${H - pad.b}" y2="${H - pad.b}"/></svg></div>`;
}
