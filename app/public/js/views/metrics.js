// US-1106: SaaS metrics for the platform team: MRR, churn, trial conversion,
// and reconciliation of invoices against the payment provider's charges.
import { api } from '../api.js';
import { esc, money, fmtDateTime, toast, errorToast, statusBadge } from '../ui.js';

const usd = (c) => money(c, 'USD');
const pct = (v) => (v == null ? '—' : `${v}%`);
const shortDate = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short' });

export async function render(root) {
  root.innerHTML = `
    <div class="row between"><h1>SaaS metrics</h1>
      <div class="row"><select data-days aria-label="Period"><option value="30">30 days</option><option value="90" selected>90 days</option>
        <option value="180">180 days</option><option value="365">1 year</option></select>
        <button class="btn" data-refresh>Recompute now</button></div></div>
    <div data-body><div class="empty">Loading…</div></div>`;
  const body = root.querySelector('[data-body]');
  const draw = async () => {
    const days = root.querySelector('[data-days]').value;
    const [m, rec] = await Promise.all([api(`/platform/metrics?days=${days}`), api('/platform/reconciliation?days=30')]);
    if (!m.summary) { body.innerHTML = '<div class="empty">No metrics yet. Use “Recompute now”.</div>'; return; }
    const s = m.summary;
    const growth = s.mrr_growth_pct == null ? '' : `<span class="small ${s.mrr_growth_pct < 0 ? 'text-danger' : 'muted'}">${s.mrr_growth_pct > 0 ? '+' : ''}${s.mrr_growth_pct}% vs 30 days ago</span>`;
    body.innerHTML = `
      <p class="muted small">As of ${esc(s.as_of)} (UTC), updated ${esc(fmtDateTime(s.computed_at))}. Figures come from subscription invoices, so they match what was billed.</p>
      <div class="kpis">
        <div class="kpi"><div class="label">Monthly recurring revenue</div><div class="value">${usd(s.mrr_cents)}</div>${growth}</div>
        <div class="kpi"><div class="label">Annual run rate</div><div class="value">${usd(s.arr_cents)}</div></div>
        <div class="kpi"><div class="label">Paying businesses</div><div class="value">${s.paying_businesses}</div>
          <span class="small muted">${usd(s.arpa_cents)} average each</span></div>
        <div class="kpi"><div class="label">On trial</div><div class="value">${s.trialing}</div></div>
      </div>
      <div class="kpis" style="margin-top:.75rem">
        <div class="kpi"><div class="label">New subscriptions (30 days)</div><div class="value">${s.new_30d}</div></div>
        <div class="kpi"><div class="label">Churned businesses (30 days)</div><div class="value">${s.churned_30d}</div>
          <span class="small muted">${pct(s.logo_churn_30d_pct)} of paying</span></div>
        <div class="kpi"><div class="label">Revenue churn (30 days)</div><div class="value">${pct(s.revenue_churn_30d_pct)}</div></div>
        <div class="kpi"><div class="label">Trial conversion (90 days)</div><div class="value">${pct(s.trial_conversion_90d_pct)}</div>
          <span class="small muted">${s.trials_converted_90d} of ${s.trials_ended_90d} trials that ended</span></div>
        <div class="kpi"><div class="label">Collected (30 days)</div><div class="value">${usd(s.collected_30d_cents)}</div></div>
      </div>

      <div class="card" style="margin-top:1rem">
        <div class="row between"><h2>Monthly recurring revenue</h2>
          <button class="btn sm" data-toggle aria-pressed="false">Show table</button></div>
        <div class="chart" data-chart></div>
        <div data-table hidden></div>
      </div>

      <div class="card" style="margin-top:1rem">
        <div class="row between"><h2>Reconciliation with the payment provider (30 days)</h2>
          ${rec.reconciled ? statusBadge('✓ Reconciled', 'ok') : statusBadge(`⚠ ${rec.unmatched.length} to check`, 'danger')}</div>
        <p class="small">Invoiced and paid: <b>${usd(rec.invoiced_cents)}</b> · Charged by the provider: <b>${usd(rec.charged_cents)}</b>
          ${rec.invoiced_cents !== rec.charged_cents ? ` · <span class="text-danger">difference ${usd(rec.charged_cents - rec.invoiced_cents)}</span>` : ''}</p>
        ${rec.unmatched.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Problem</th><th>Business</th><th>Reference</th><th>When</th><th class="num">Amount</th><th>Note</th></tr></thead>
          <tbody>${rec.unmatched.map((u) => `<tr>
            <td>${u.kind === 'charge_without_invoice' ? 'Charged, but no paid invoice' : 'Invoice paid, but no charge'}</td>
            <td>${esc(u.tenant_name || '—')}</td><td><code class="small">${esc(u.reference)}</code></td>
            <td class="nowrap">${esc(fmtDateTime(u.at))}</td><td class="num">${usd(u.amount_cents)}</td><td class="small muted">${esc(u.description)}</td></tr>`).join('')}
          </tbody></table></div>` : '<p class="muted small">Every provider charge matches a paid invoice, and every paid invoice has its charge.</p>'}
        <details style="margin-top:.5rem"><summary class="small">By day</summary>
          <div class="table-wrap"><table><thead><tr><th>Day</th><th class="num">Invoices</th><th class="num">Invoiced</th><th class="num">Charges</th><th class="num">Charged</th><th></th></tr></thead>
          <tbody>${rec.days.map((d) => `<tr><td>${esc(d.day)}</td><td class="num">${d.invoices}</td><td class="num">${usd(d.invoiced_cents)}</td>
            <td class="num">${d.charges}</td><td class="num">${usd(d.charged_cents)}</td>
            <td>${d.matches ? statusBadge('matches', 'ok') : statusBadge('differs', 'danger')}</td></tr>`).join('')}</tbody></table></div>
        </details>
      </div>`;

    lineChart(body.querySelector('[data-chart]'), m.rows);
    const table = body.querySelector('[data-table]');
    table.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>Day</th><th class="num">MRR</th><th class="num">Paying</th><th class="num">Trialing</th><th class="num">New</th>
        <th class="num">Churned</th><th class="num">Trials ended</th><th class="num">Converted</th><th class="num">Collected</th></tr></thead>
      <tbody>${m.rows.slice().reverse().map((r) => `<tr><td>${esc(r.day)}</td><td class="num">${usd(r.mrr_cents)}</td>
        <td class="num">${r.paying_businesses}</td><td class="num">${r.trialing}</td><td class="num">${r.new_subscriptions || ''}</td>
        <td class="num">${r.churned || ''}</td><td class="num">${r.trials_ended || ''}</td><td class="num">${r.trials_converted || ''}</td>
        <td class="num">${r.collected_cents ? usd(r.collected_cents) : ''}</td></tr>`).join('')}</tbody></table></div>`;
    const toggle = body.querySelector('[data-toggle]');
    toggle.addEventListener('click', () => {
      const showTable = table.hidden;
      table.hidden = !showTable;
      body.querySelector('[data-chart]').hidden = showTable;
      toggle.textContent = showTable ? 'Show chart' : 'Show table';
      toggle.setAttribute('aria-pressed', String(showTable));
    });
  };
  root.querySelector('[data-days]').addEventListener('change', () => draw().catch(errorToast));
  root.querySelector('[data-refresh]').addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      await api('/platform/metrics/refresh', { method: 'POST' });
      toast('Metrics recomputed', 'ok');
      await draw();
    } catch (err) { errorToast(err); } finally { e.target.disabled = false; }
  });
  await draw();
}

/** Single-series line (MRR per day) with a hover crosshair and tooltip. */
function lineChart(el, rows) {
  const W = 900;
  const H = 240;
  const pad = { l: 64, r: 12, t: 12, b: 26 };
  const max = Math.max(100, ...rows.map((r) => r.mrr_cents));
  const step = niceStep(max / 4);
  const top = Math.ceil(max / step) * step;
  const x = (i) => pad.l + (rows.length === 1 ? 0 : (i * (W - pad.l - pad.r)) / (rows.length - 1));
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / top);
  const ticks = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  const labelEvery = Math.max(1, Math.ceil(rows.length / 8));
  const d = rows.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r.mrr_cents).toFixed(1)}`).join('');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Line chart of monthly recurring revenue per day, from ${esc(rows[0].day)} to ${esc(rows.at(-1).day)}">
    ${ticks.map((v) => `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">$${(v / 100).toLocaleString()}</text>`).join('')}
    ${rows.map((r, i) => (i % labelEvery === 0 || i === rows.length - 1
    ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${esc(shortDate(r.day))}</text>` : '')).join('')}
    <line class="axis" x1="${pad.l}" x2="${W - pad.r}" y1="${H - pad.b}" y2="${H - pad.b}"/>
    <path class="line" d="${d}"/>
    <line class="crosshair hidden" data-cross y1="${pad.t}" y2="${H - pad.b}"/>
    <circle class="dot hidden" data-dot r="4"/>
    <rect class="hit" x="${pad.l}" y="${pad.t}" width="${W - pad.l - pad.r}" height="${H - pad.t - pad.b}"/>
  </svg><div class="tooltip hidden" data-tip></div>`;
  const svg = el.querySelector('svg');
  const tip = el.querySelector('[data-tip]');
  const cross = el.querySelector('[data-cross]');
  const dot = el.querySelector('[data-dot]');
  const hide = () => [tip, cross, dot].forEach((n) => n.classList.add('hidden'));
  svg.addEventListener('mousemove', (e) => {
    const box = svg.getBoundingClientRect();
    const scale = box.width / W;
    const px = (e.clientX - box.left) / scale;
    const i = Math.max(0, Math.min(rows.length - 1, Math.round(((px - pad.l) / (W - pad.l - pad.r)) * (rows.length - 1))));
    const r = rows[i];
    cross.setAttribute('x1', x(i));
    cross.setAttribute('x2', x(i));
    dot.setAttribute('cx', x(i));
    dot.setAttribute('cy', y(r.mrr_cents));
    tip.innerHTML = `<b>${esc(shortDate(r.day))}</b><br>${usd(r.mrr_cents)} MRR · ${r.paying_businesses} paying`
      + `${r.new_subscriptions ? `<br>+${r.new_subscriptions} new` : ''}${r.churned ? `<br>−${r.churned} churned` : ''}`;
    tip.style.left = `${x(i) * scale}px`;
    tip.style.top = `${y(r.mrr_cents) * scale}px`;
    [tip, cross, dot].forEach((n) => n.classList.remove('hidden'));
  });
  svg.addEventListener('mouseleave', hide);
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * p) return m * p;
  return 10 * p;
}
