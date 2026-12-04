// Internal platform console (US-105, US-1301).
import { api } from '../api.js';
import { esc, money, fmtDate, fmtDateTime, toast, errorToast, statusBadge, confirmDialog } from '../ui.js';

export async function render(root) {
  const { tenants, totals } = await api('/platform/tenants');
  root.innerHTML = `<h1>Platform console</h1>
    <div class="kpis">
      <div class="kpi"><div class="label">Tenants</div><div class="value">${totals.tenants}</div></div>
      <div class="kpi"><div class="label">Active</div><div class="value">${totals.active}</div></div>
      <div class="kpi"><div class="label">On trial</div><div class="value">${totals.trialing}</div></div>
      <div class="kpi"><div class="label">Monthly recurring revenue</div><div class="value">${money(totals.mrr_cents, 'USD')}</div></div>
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>Business</th><th>Owner</th><th>Plan</th><th>Subscription</th><th class="num">Stores / regs / staff</th>
        <th class="num">Sales (30d)</th><th>Last sale</th><th>Status</th><th></th></tr></thead>
      <tbody>${tenants.map((t) => `<tr>
        <td><b>${esc(t.name)}</b><br><span class="muted small">${esc(t.slug)} · ${esc(t.business_type)} · ${esc(t.currency)} · since ${esc(fmtDate(t.created_at))}</span></td>
        <td class="small">${esc(t.owner_email || '')}</td>
        <td>${esc(t.plan_code)}</td>
        <td>${statusBadge(t.subscription_status.replace('_', ' '), t.subscription_status === 'active' ? 'ok' : t.subscription_status === 'trialing' ? 'brand' : 'danger')}
          ${t.subscription_status === 'trialing' ? `<br><span class="muted small">ends ${esc(fmtDate(t.trial_ends_at))}</span>` : ''}</td>
        <td class="num">${t.stores} / ${t.registers} / ${t.users}</td>
        <td class="num">${t.sales_30d}</td>
        <td class="small">${t.last_sale_at ? esc(fmtDateTime(t.last_sale_at)) : '<span class="muted">never</span>'}</td>
        <td>${t.status === 'active' ? statusBadge('active', 'ok') : statusBadge('suspended', 'danger')}</td>
        <td>${t.status === 'active'
          ? `<button class="btn sm danger" data-suspend="${t.id}" data-name="${esc(t.name)}">Suspend</button>`
          : `<button class="btn sm" data-reactivate="${t.id}" data-name="${esc(t.name)}">Reactivate</button>`}</td></tr>`).join('')}
      </tbody></table></div>`;

  root.querySelector('tbody').addEventListener('click', async (e) => {
    const s = e.target.closest('[data-suspend]');
    const r = e.target.closest('[data-reactivate]');
    const btn = s || r;
    if (!btn) return;
    const action = s ? 'suspend' : 'reactivate';
    const ok = await confirmDialog(`${s ? 'Suspend' : 'Reactivate'} ${btn.dataset.name}?`,
      s ? 'Their staff will be signed out and unable to sell. Data is kept.' : 'Their staff will be able to sign in and sell again.',
      { danger: Boolean(s), confirmText: s ? 'Suspend' : 'Reactivate' });
    if (!ok) return;
    try {
      await api(`/platform/tenants/${btn.dataset[s ? 'suspend' : 'reactivate']}/${action}`, { method: 'POST', body: { reason: 'Manual action from console' } });
      toast(`${btn.dataset.name} ${s ? 'suspended' : 'reactivated'}`, 'ok');
      render(root);
    } catch (err) { errorToast(err); }
  });
}
