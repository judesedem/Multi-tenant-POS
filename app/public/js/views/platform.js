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
      </tbody></table></div>
    <h2 style="margin-top:1.5rem">Failed payments (dunning)</h2>
    <div data-dunning><div class="empty">Loading…</div></div>`;
  dunning(root.querySelector('[data-dunning]')).catch(errorToast);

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

// US-1105: failed subscription charges, their retries, and the schedule.
async function dunning(el) {
  const d = await api('/platform/dunning');
  const STATUS = { failed: ['retrying', 'warn'], uncollectible: ['written off', 'danger'] };
  el.innerHTML = `
    <form class="row card" data-schedule style="align-items:flex-end;margin-bottom:1rem">
      <label class="field"><span>Retry a failed charge this many days after the first failure</span>
        <input name="days" value="${esc(d.retry_days.join(', '))}" style="max-width:12rem" placeholder="1, 3, 7"></label>
      <button class="btn">Save schedule</button>
      <p class="muted small" style="flex-basis:100%;margin:0">After the last retry fails the business is suspended. The business is emailed after every failure.
        Recovered in the last 30 days: <b>${d.recovered_30d.n}</b> payments, <b>${money(d.recovered_30d.cents, 'USD')}</b>.</p>
    </form>
    ${d.invoices.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Business</th><th class="num">Amount</th><th>Status</th><th class="num">Tries</th><th>Last error</th><th>Next retry</th><th></th></tr></thead>
      <tbody>${d.invoices.map((i) => `<tr>
        <td><b>${esc(i.tenant_name)}</b><div class="muted small">${esc(i.slug)} · past due since ${esc(fmtDate(i.past_due_since || i.created_at))}
          ${i.tenant_status === 'suspended' ? ' · suspended' : ''}</div></td>
        <td class="num">${money(i.amount_cents, 'USD')}</td>
        <td>${statusBadge(...STATUS[i.status])}</td>
        <td class="num">${i.attempts}</td>
        <td class="small">${esc(i.last_error)}</td>
        <td class="nowrap">${i.next_retry_at ? esc(fmtDateTime(i.next_retry_at)) : '<span class="muted">—</span>'}</td>
        <td>${i.status === 'failed' && i.tenant_status === 'active' ? `<button class="btn sm" data-retry="${i.id}">Retry now</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">No failed payments.</div>'}`;
  el.querySelector('[data-schedule]').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/platform/dunning', { method: 'PUT', body: { retry_days: e.target.days.value } });
      toast('Retry schedule saved', 'ok');
      dunning(el).catch(errorToast);
    } catch (err) { errorToast(err); }
  });
  el.querySelectorAll('[data-retry]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const r = await api(`/platform/invoices/${b.dataset.retry}/retry`, { method: 'POST' });
      toast(r.recovered ? 'Payment collected' : r.suspended ? 'Failed again: business suspended' : 'Failed again; next retry scheduled', r.recovered ? 'ok' : 'error');
      dunning(el).catch(errorToast);
    } catch (err) { errorToast(err); b.disabled = false; }
  }));
}
