// Internal platform console (US-105, US-1301).
import { api } from '../api.js';
import { esc, money, fmtDate, fmtDateTime, toast, errorToast, statusBadge, confirmDialog, modal } from '../ui.js';
import { startSupportSession } from '../state.js';

export async function render(root) {
  const { tenants, totals } = await api('/platform/tenants');
  root.innerHTML = `<h1>Platform console</h1>
    <div class="kpis">
      <div class="kpi"><div class="label">Tenants</div><div class="value">${totals.tenants}</div></div>
      <div class="kpi"><div class="label">Active</div><div class="value">${totals.active}</div></div>
      <div class="kpi"><div class="label">On trial</div><div class="value">${totals.trialing}</div></div>
      <div class="kpi"><div class="label">Monthly recurring revenue</div><div class="value">${money(totals.mrr_cents, 'USD')}</div></div>
    </div>
    <input type="search" data-q placeholder="Search by name, business ID, domain or email" aria-label="Search businesses" style="max-width:28rem;margin-bottom:.75rem">
    <div class="table-wrap"><table data-tenants>
      <thead><tr><th>Business</th><th>Owner</th><th>Region</th><th>Plan</th><th>Subscription</th><th class="num">Stores / regs / staff</th>
        <th class="num">Sales (30d)</th><th>Last sale</th><th>Last sign-in</th><th>Last sync</th><th>Status</th><th></th></tr></thead>
      <tbody>${tenants.map((t) => `<tr data-id="${t.id}">
        <td><b>${esc(t.name)}</b><br><span class="muted small">${esc(t.slug)} · ${esc(t.business_type)} · ${esc(t.currency)} · since ${esc(fmtDate(t.created_at))}</span></td>
        <td class="small">${esc(t.owner_email || '')}</td>
        <td title="${t.last_backup_at ? `Last backup ${new Date(t.last_backup_at).toLocaleString()}` : 'No backup yet'}">${esc(t.region_code)}</td><td>${esc(t.plan_code)}</td>
        <td>${statusBadge(t.subscription_status.replace('_', ' '), t.subscription_status === 'active' ? 'ok' : t.subscription_status === 'trialing' ? 'brand' : 'danger')}
          ${t.subscription_status === 'trialing' ? `<br><span class="muted small">ends ${esc(fmtDate(t.trial_ends_at))}</span>` : ''}</td>
        <td class="num">${t.stores} / ${t.registers} / ${t.users}</td>
        <td class="num">${t.sales_30d}</td>
        <td class="small">${t.last_sale_at ? esc(fmtDateTime(t.last_sale_at)) : '<span class="muted">never</span>'}</td>
        <td class="small">${t.last_login_at ? esc(fmtDateTime(t.last_login_at)) : '<span class="muted">never</span>'}</td>
        <td class="small">${t.last_sync_at ? esc(fmtDateTime(t.last_sync_at)) : '<span class="muted">never</span>'}
          ${t.queued_sales ? `<br>${statusBadge(`${t.queued_sales} waiting`, 'warn')}` : ''}</td>
        <td>${t.closed_at ? `${statusBadge('closed', 'danger')}<div class="muted small">deleted ${esc(fmtDate(t.deletion_due_at))}</div>`
          : t.status === 'active' ? statusBadge('active', 'ok') : statusBadge('suspended', 'danger')}</td>
        <td class="nowrap">${t.status === 'active'
          ? `<button class="btn sm" data-impersonate="${t.id}" data-name="${esc(t.name)}">Sign in as…</button>
             <button class="btn sm" data-currency="${t.id}" data-name="${esc(t.name)}">Currency…</button>
             <button class="btn sm danger" data-suspend="${t.id}" data-name="${esc(t.name)}">Suspend</button>`
          : `<button class="btn sm" data-reactivate="${t.id}" data-name="${esc(t.name)}">Reactivate</button>`}</td></tr>`).join('')}
      </tbody></table></div>
    <h2 style="margin-top:1.5rem">Support sessions</h2>
    <div data-support><div class="empty">Loading…</div></div>
    <h2 style="margin-top:1.5rem">Failed payments (dunning)</h2>
    <div data-dunning><div class="empty">Loading…</div></div>`;
  dunning(root.querySelector('[data-dunning]')).catch(errorToast);
  supportSessions(root.querySelector('[data-support]')).catch(errorToast);

  // The server decides what matches; the table just hides the rest.
  let timer;
  root.querySelector('[data-q]').addEventListener('input', (e) => {
    clearTimeout(timer);
    const term = e.target.value.trim();
    timer = setTimeout(async () => {
      try {
        const found = new Set((await api(`/platform/tenants?q=${encodeURIComponent(term)}`)).tenants.map((t) => t.id));
        if (term !== e.target.value.trim()) return;
        for (const tr of root.querySelectorAll('[data-tenants] tbody tr')) tr.classList.toggle('hidden', !found.has(tr.dataset.id));
      } catch (err) { errorToast(err); }
    }, 250);
  });

  root.querySelector('[data-tenants] tbody').addEventListener('click', async (e) => {
    const imp = e.target.closest('[data-impersonate]');
    if (imp) { impersonate(imp.dataset.impersonate, imp.dataset.name); return; }
    const cur = e.target.closest('[data-currency]');
    if (cur) {
      const currency = prompt(`New currency code for ${cur.dataset.name}. Recorded amounts are not converted.`);
      const reason = currency && prompt('Reason (kept in their audit log):');
      if (!reason) return;
      try {
        await api(`/platform/tenants/${cur.dataset.currency}/currency`, { method: 'POST', body: { currency, reason } });
        toast('Currency changed', 'ok');
        render(root);
      } catch (err) { errorToast(err); }
      return;
    }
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

// US-1302: sign in as one of a business's users to reproduce a problem.
async function impersonate(tenantId, name) {
  const members = await api(`/platform/tenants/${tenantId}/members`).catch((err) => { errorToast(err); return null; });
  if (!members) return;
  modal({
    title: `Sign in to ${name} as…`,
    body: `<form class="stack" data-f>
      <label class="field"><span>Person</span><select name="member">${members.map((m) =>
        `<option value="${m.id}">${esc(m.name)} (${esc(m.role)}) · ${esc(m.email)}</option>`).join('')}</select></label>
      <label class="field"><span>Reason (ticket and problem)</span><textarea name="reason" rows="3" minlength="10" maxlength="500" required
        placeholder="e.g. Ticket 4821: receipts print without the VAT line"></textarea></label>
      <label class="field"><span>For</span><select name="minutes"><option value="15">15 minutes</option><option value="30" selected>30 minutes</option>
        <option value="60">60 minutes</option></select></label>
      <p class="small muted">The business's owners are emailed straight away. Every request you make is recorded. You cannot change
        passwords, staff, billing, API keys or webhooks, or export customer data.</p>
      <p class="error-text" data-err></p></form>`,
    foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Start support session</button>',
    onOpen: (m) => m.querySelector('[data-ok]').addEventListener('click', async () => {
      const f = m.querySelector('[data-f]');
      if (!f.reportValidity()) return;
      try {
        const r = await api('/platform/impersonations', { method: 'POST',
          body: { tenant_id: tenantId, member_id: f.member.value, reason: f.reason.value, minutes: Number(f.minutes.value) } });
        startSupportSession(r.token);
        location.hash = '#/';
        location.reload();
      } catch (err) { m.querySelector('[data-err]').textContent = err.message; }
    }),
  });
}

async function supportSessions(el) {
  const rows = await api('/platform/impersonations');
  const STATE = { active: ['active', 'warn'], expired: ['expired', ''], ended: ['ended', ''] };
  el.innerHTML = rows.length ? `<div class="table-wrap"><table>
    <thead><tr><th>Started</th><th>Agent</th><th>Business · as</th><th>Reason</th><th class="num">Requests</th><th>State</th><th></th></tr></thead>
    <tbody>${rows.map((r) => `<tr>
      <td class="nowrap">${esc(fmtDateTime(r.started_at))}</td><td>${esc(r.admin_name)}</td>
      <td>${esc(r.tenant_name)}<div class="muted small">as ${esc(r.member_name)}</div></td>
      <td class="small">${esc(r.reason)}</td>
      <td class="num">${r.requests}${r.changes ? `<div class="muted small">${r.changes} changes</div>` : ''}</td>
      <td>${statusBadge(...STATE[r.state])}<div class="muted small">${r.ended_at ? esc(r.ended_reason) : `until ${esc(fmtDateTime(r.expires_at))}`}</div></td>
      <td class="nowrap"><button class="btn sm" data-actions="${r.id}">Requests</button>
        ${r.state === 'active' ? `<button class="btn sm danger" data-end="${r.id}">End</button>` : ''}</td></tr>`).join('')}
    </tbody></table></div>` : '<div class="empty">No support sessions yet.</div>';
  el.querySelectorAll('[data-actions]').forEach((b) => b.addEventListener('click', async () => {
    const acts = await api(`/platform/impersonations/${b.dataset.actions}/actions`).catch((err) => { errorToast(err); return null; });
    if (!acts) return;
    modal({ title: 'Requests made in this support session', wide: true,
      body: acts.length ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>Request</th><th class="num">Result</th></tr></thead>
        <tbody>${acts.map((a) => `<tr><td class="nowrap">${esc(fmtDateTime(a.at))}</td><td><code class="small">${esc(a.method)} ${esc(a.path)}</code></td>
          <td class="num ${a.status >= 400 ? 'text-danger' : ''}">${a.status}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">None.</div>',
      foot: '<button class="btn primary" data-close>Close</button>' });
  }));
  el.querySelectorAll('[data-end]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/platform/impersonations/${b.dataset.end}/end`, { method: 'POST' }); toast('Support session ended', 'ok'); supportSessions(el); }
    catch (err) { errorToast(err); }
  }));
}
