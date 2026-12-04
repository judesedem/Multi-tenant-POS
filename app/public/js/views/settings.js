// Business profile, stores & registers, billing, audit log, this device.
import { api, queuedSales, failedSales } from '../api.js';
import { loadMe } from '../app.js';
import { state, can, currentRegister, tenantKey, storeName } from '../state.js';
import { esc, money, fmtDate, fmtDateTime, modal, toast, errorToast, formValues, statusBadge, confirmDialog } from '../ui.js';

export async function render(root) {
  const t = state.me.tenant;
  const sections = [];
  if (can('settings.manage')) sections.push(['profile', 'Business profile'], ['stores', 'Stores & registers'], ['loyalty', 'Loyalty'], ['apikeys', 'API keys']);
  if (can('billing.manage')) sections.push(['billing', 'Plan & billing']);
  if (can('audit.view')) sections.push(['audit', 'Audit log']);
  sections.push(['device', 'This device']);

  root.innerHTML = `<h1>Settings</h1>
    <div class="chips" style="margin-bottom:1rem">${sections.map(([k, l], i) => `<button class="chip ${i ? '' : 'active'}" data-tab="${k}">${l}</button>`).join('')}</div>
    <div data-body></div>`;
  const body = root.querySelector('[data-body]');
  const tabs = { profile, stores, loyalty, apikeys, billing, audit, device };

  async function show(name) {
    root.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    body.innerHTML = '<div class="empty">Loading…</div>';
    try { await tabs[name](body); } catch (err) { errorToast(err); }
  }
  root.querySelector('.chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) show(b.dataset.tab);
  });
  show(sections[0][0]);

  // ---------------------------------------------------------------- profile (US-104)
  async function profile(el) {
    const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [t.timezone];
    el.innerHTML = `<form class="card stack" data-f style="max-width:760px">
      <div class="form-grid">
        <label class="field"><span>Business name</span><input type="text" name="name" required value="${esc(t.name)}"></label>
        <label class="field"><span>Business ID</span><input type="text" value="${esc(t.slug)}" disabled></label>
        <label class="field"><span>Phone</span><input type="text" name="phone" value="${esc(t.phone)}"></label>
        <label class="field"><span>Currency</span><input type="text" name="currency" maxlength="3" value="${esc(t.currency)}"></label>
        <label class="field"><span>Timezone</span><select name="timezone">${zones.map((z) => `<option ${z === t.timezone ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
      </div>
      <label class="field"><span>Address</span><input type="text" name="address" value="${esc(t.address)}"></label>
      <label class="field"><span>Receipt header</span><input type="text" name="receipt_header" value="${esc(t.receipt_header)}"></label>
      <label class="field"><span>Receipt footer</span><input type="text" name="receipt_footer" value="${esc(t.receipt_footer)}"></label>
      <p class="muted small">The currency cannot change after the first sale.</p>
      <label class="checkbox"><input type="checkbox" name="allow_negative_stock" ${t.allow_negative_stock ? 'checked' : ''}>
        Allow selling items the system shows as out of stock (stock can go below zero)</label>
      <label class="field"><span>Largest card sale to accept while offline (${esc(t.currency)})</span>
        <input type="text" inputmode="decimal" name="offline_card_limit" value="${(t.offline_card_limit_cents / 100).toFixed(2)}" style="max-width:10rem"></label>
      <p class="muted small">When the till has no connection, card payments up to this amount are kept and charged once it is back online.
        If the charge fails, the sale appears under Sales → Payment issues. 0.00 means cards need a connection.</p>
      <div class="row end"><button class="btn primary">Save</button></div></form>`;
    el.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/tenant', { method: 'PUT', body: formValues(e.target) });
        await loadMe();
        toast('Saved', 'ok');
      } catch (err) { errorToast(err); }
    });
  }

  // ---------------------------------------------------------------- loyalty rules (US-703)
  async function loyalty(el) {
    const l = state.me.tenant;
    el.innerHTML = `<form class="card stack" data-f style="max-width:760px">
      <label class="checkbox"><input type="checkbox" name="loyalty_enabled" ${l.loyalty_enabled ? 'checked' : ''}>
        Customers earn points when they buy, and can use them on later purchases</label>
      <div class="form-grid">
        <label class="field"><span>Points earned per 1.00 ${esc(t.currency)} spent</span>
          <input type="number" name="loyalty_points_per_unit" min="0" max="1000" step="0.01" required value="${l.loyalty_points_per_unit}"></label>
        <label class="field"><span>Value of one point, in cents (1/100 ${esc(t.currency)})</span>
          <input type="number" name="loyalty_point_value_cents" min="0.01" max="100000" step="0.01" required value="${l.loyalty_point_value_cents}"></label>
        <label class="field"><span>Fewest points a customer can use at once</span>
          <input type="number" name="loyalty_min_redeem_points" min="1" step="1" required value="${l.loyalty_min_redeem_points}"></label>
        <label class="field"><span>Points can pay for at most this % of a sale</span>
          <input type="number" name="loyalty_max_redeem_pct" min="1" max="100" step="1" required value="${l.loyalty_max_redeem_pct}"></label>
      </div>
      <p class="muted small" data-example></p>
      <p class="muted small">Points are earned on what the customer pays after discounts and points. Refunds take back the
        points earned and return points used, in proportion. Points never count towards a cashier's discount limit.</p>
      <p class="error-text" data-err></p>
      <div class="row end"><button class="btn primary">Save</button></div></form>`;
    const f = el.querySelector('form');
    const example = () => {
      const v = formValues(f);
      const spend = 10000;
      const earn = Math.floor((spend / 100) * Number(v.loyalty_points_per_unit || 0));
      el.querySelector('[data-example]').textContent = `Example: spending ${money(spend)} earns ${earn} points, worth `
        + `${money(Math.round(earn * Number(v.loyalty_point_value_cents || 0)))} off a later purchase `
        + `(${(earn && Number(v.loyalty_point_value_cents) ? ((earn * Number(v.loyalty_point_value_cents)) / spend) * 100 : 0).toFixed(1)}% back).`;
    };
    f.addEventListener('input', example);
    example();
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/tenant/loyalty', { method: 'PUT', body: formValues(f) });
        await loadMe();
        toast('Loyalty rules saved', 'ok');
      } catch (err) { f.querySelector('[data-err]').textContent = err.message; }
    });
  }

  // ---------------------------------------------------------------- API keys (US-1001)
  async function apikeys(el) {
    const [keys, perms] = await Promise.all([api('/api-keys'), api('/api-keys/permissions')]);
    el.innerHTML = `<div class="card stack">
      <div class="row between"><h2>API keys</h2><div class="row"><a class="btn" href="/api-docs.html" target="_blank" rel="noopener">API documentation</a>
        <button class="btn primary" data-new>New key</button></div></div>
      <p class="muted small">Keys let your own systems (accounting, e-commerce, spreadsheets) read and update this business through the
        TillCloud API. Each key only has the permissions you give it. Treat keys like passwords, and revoke any you no longer use.</p>
      ${keys.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Name</th><th>Key</th><th>Permissions</th><th class="num">Per minute</th><th>Last used</th><th></th></tr></thead>
        <tbody>${keys.map((k) => `<tr class="${k.revoked_at ? 'muted' : ''}">
          <td><b>${esc(k.name)}</b><div class="muted small">by ${esc(k.created_by_name || '')} · ${fmtDate(k.created_at)}</div></td>
          <td><code>${esc(k.prefix)}_…</code></td>
          <td class="small">${k.permissions.map((p) => `<span class="badge">${esc(p)}</span>`).join(' ')}</td>
          <td class="num">${k.rate_limit_per_minute}</td>
          <td class="nowrap">${k.last_used_at ? fmtDateTime(k.last_used_at) : '<span class="muted">Never</span>'}</td>
          <td>${k.revoked_at ? statusBadge('Revoked', '') : `<button class="btn sm danger" data-revoke="${k.id}">Revoke</button>`}</td></tr>`).join('')}</tbody></table></div>`
        : '<div class="empty">No API keys yet.</div>'}</div>`;
    el.querySelectorAll('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
      if (!(await confirmDialog('Revoke this key?', 'Anything using it stops working straight away.', { confirmText: 'Revoke', danger: true }))) return;
      try { await api(`/api-keys/${b.dataset.revoke}/revoke`, { method: 'POST' }); toast('Key revoked', 'ok'); apikeys(el); } catch (err) { errorToast(err); }
    }));
    el.querySelector('[data-new]').addEventListener('click', () => modal({
      title: 'New API key',
      body: `<form class="stack" data-f>
        <label class="field"><span>Name</span><input name="name" required maxlength="80" placeholder="e.g. Accounting sync"></label>
        <div><b>What can it do?</b></div>
        ${perms.map((p) => `<label class="checkbox"><input type="checkbox" name="perm" value="${p.key}" ${can(p.key) ? '' : 'disabled'}>
          ${esc(p.label)} <code class="small muted">${esc(p.key)}</code></label>`).join('')}
        <label class="field"><span>Requests per minute</span><input type="number" name="rate" min="1" max="10000" value="120" style="max-width:8rem"></label>
        <p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Create key</button>',
      onOpen: (m, close) => m.querySelector('[data-ok]').addEventListener('click', async () => {
        const f = m.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          const r = await api('/api-keys', { method: 'POST', body: { name: f.name.value,
            permissions: [...f.querySelectorAll('[name=perm]:checked')].map((x) => x.value), rate_limit_per_minute: Number(f.rate.value) } });
          close();
          modal({
            title: 'Copy your API key',
            body: `<div class="stack"><p>This is the only time the key is shown. Store it somewhere safe, like your integration's secret settings.</p>
              <span class="secret" style="word-break:break-all">${esc(r.key)}</span>
              <button class="btn" data-copy>Copy</button></div>`,
            foot: '<button class="btn primary" data-close>Done</button>',
            onOpen: (k) => k.querySelector('[data-copy]').addEventListener('click', async () => {
              try { await navigator.clipboard.writeText(r.key); toast('Copied', 'ok'); } catch { toast('Copy is not available here', 'error'); }
            }),
          }).done.then(() => apikeys(el));
        } catch (err) { m.querySelector('[data-err]').textContent = err.message; }
      }),
    }));
  }

  // ---------------------------------------------------------------- stores & registers (US-301)
  async function stores(el) {
    const [data, lists] = await Promise.all([api('/stores'), api('/price-lists')]);
    el.innerHTML = `<div class="row end" style="margin-bottom:1rem">
        <a class="btn" href="#/registers">Register status</a><button class="btn" data-add-store>Add store</button><button class="btn primary" data-add-reg>Add register</button></div>
      <div class="grid-2">${data.stores.map((s) => `<div class="card"><h2>${esc(s.name)}</h2><p class="muted small">${esc(s.address)}</p>
        <label class="field" style="margin-bottom:.75rem"><span>Prices</span><select data-store-list="${s.id}">
          <option value="">Normal prices</option>${lists.map((l) => `<option value="${l.id}" ${l.id === s.price_list_id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}
        </select></label>
        <table><tbody>${data.registers.filter((r) => r.store_id === s.id).map((r) => `<tr><td>${esc(r.name)}</td>
          <td class="muted small">${r.id === currentRegister()?.id ? 'this device' : ''}</td></tr>`).join('') || '<tr><td class="muted">No registers</td></tr>'}</tbody></table></div>`).join('')}</div>`;
    // US-306: which price list each store sells from.
    el.querySelectorAll('[data-store-list]').forEach((sel) => sel.addEventListener('change', async () => {
      try {
        await api(`/stores/${sel.dataset.storeList}/price-list`, { method: 'PUT', body: { price_list_id: sel.value || null } });
        await loadMe();
        toast('Store prices updated', 'ok');
      } catch (err) { errorToast(err); }
    }));
    el.querySelector('[data-add-store]').addEventListener('click', () => simpleForm('Add store',
      `<label class="field"><span>Name</span><input type="text" name="name" required></label>
       <label class="field"><span>Address</span><input type="text" name="address"></label>`, '/stores', () => stores(el)));
    el.querySelector('[data-add-reg]').addEventListener('click', () => simpleForm('Add register',
      `<label class="field"><span>Name</span><input type="text" name="name" required placeholder="Till 2"></label>
       <label class="field"><span>Store</span><select name="store_id">${data.stores.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>`,
      '/registers', () => stores(el)));
  }

  function simpleForm(title, fields, path, after) {
    modal({
      title,
      body: `<form class="stack" data-f>${fields}<p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Save</button>',
      onOpen: (el, close) => el.querySelector('[data-ok]').addEventListener('click', async () => {
        const f = el.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          await api(path, { method: 'POST', body: formValues(f) });
          close();
          await loadMe();
          after();
        } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
      }),
    });
  }

  // ---------------------------------------------------------------- billing (US-1101..1104)
  async function billing(el) {
    const b = await api('/billing');
    const status = b.tenant.subscription_status;
    el.innerHTML = `
      <div class="card"><div class="row between"><div>
        <h2>Current plan: ${esc(b.plans.find((p) => p.code === b.tenant.plan_code)?.name)}</h2>
        <p class="muted">${status === 'trialing' ? `Free trial ends ${esc(fmtDate(b.tenant.trial_ends_at))}` : `Status: ${esc(status.replace('_', ' '))}`}</p></div>
        ${statusBadge(status.replace('_', ' '), status === 'active' ? 'ok' : status === 'trialing' ? 'brand' : 'danger')}</div>
        <p class="small">Using ${b.usage.stores} store(s), ${b.usage.registers} register(s), ${b.usage.users} staff.</p></div>
      <div class="kpis" style="margin-top:1rem">${b.plans.map((p) => `<div class="kpi">
        <div class="label">${esc(p.name)}</div><div class="value">${money(p.price_cents, 'USD')}<span class="muted small"> / month</span></div>
        <p class="small">Up to ${p.max_stores} store(s), ${p.max_registers} registers, ${p.max_users} staff</p>
        ${p.code === b.tenant.plan_code && status === 'active' ? statusBadge('current plan', 'ok')
          : `<button class="btn ${p.code === b.tenant.plan_code ? 'primary' : ''} block" data-plan="${p.code}">${status === 'active' ? 'Switch' : 'Subscribe'}</button>`}
      </div>`).join('')}</div>
      <p class="muted small">Demo mode: payment is simulated and no card is charged.</p>
      <h2 style="margin-top:1rem">Invoices</h2>
      ${b.invoices.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>Plan</th><th>Period</th><th>Reference</th><th class="num">Amount</th><th>Status</th></tr></thead>
        <tbody>${b.invoices.map((i) => `<tr><td>${esc(fmtDate(i.created_at))}</td><td>${esc(i.plan_code)}</td><td>${esc(i.period_start)} – ${esc(i.period_end)}</td>
          <td class="muted small">${esc(i.reference)}</td><td class="num">${money(i.amount_cents, 'USD')}</td>
          <td>${statusBadge(i.status, i.status === 'paid' ? 'ok' : 'danger')}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No invoices yet.</p>'}`;
    el.querySelectorAll('[data-plan]').forEach((btn) => btn.addEventListener('click', async () => {
      const plan = b.plans.find((p) => p.code === btn.dataset.plan);
      if (!(await confirmDialog(`Subscribe to ${plan.name}?`, `${money(plan.price_cents, 'USD')} per month (simulated payment).`))) return;
      try {
        await api('/billing/subscribe', { method: 'POST', body: { plan_code: plan.code } });
        await loadMe();
        toast(`You are now on ${plan.name}`, 'ok');
        location.reload();
      } catch (err) { errorToast(err); }
    }));
  }

  // ---------------------------------------------------------------- audit (US-1201)
  async function audit(el) {
    const rows = await api('/audit?limit=300');
    el.innerHTML = `<p class="muted small">Every price change, refund, void, discount approval, cash movement, staff and settings change. Entries cannot be edited or deleted.</p>
      <div class="table-wrap"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead>
      <tbody>${rows.map((r) => `<tr><td style="white-space:nowrap">${esc(fmtDateTime(r.created_at))}</td><td>${esc(r.actor_name)}</td>
        <td><code>${esc(r.action)}</code></td><td class="small muted">${esc(describe(r.details))}</td></tr>`).join('')}</tbody></table></div>`;
  }

  // ---------------------------------------------------------------- device
  async function device(el) {
    const reg = currentRegister();
    const q = queuedSales();
    const failed = failedSales();
    el.innerHTML = `<div class="card stack" style="max-width:640px">
      <p><b>Register:</b> ${reg ? `${esc(reg.name)} (${esc(storeName(reg.store_id))})` : 'not chosen'}</p>
      <p><b>Connection:</b> ${state.online ? 'online' : 'offline'} · <b>Sales waiting to sync:</b> ${q.length} · <b>Rejected offline sales:</b> ${failed.length}</p>
      <p><b>Your businesses:</b> ${state.me.memberships.map((m) => `${esc(m.name)} <span class="muted small">(${esc(m.slug)})</span>`).join(', ')}</p>
      <div class="row">
        <button class="btn" data-reg>Change register</button>
        ${failed.length ? '<button class="btn danger" data-clear-failed>Discard rejected sales</button>' : ''}
      </div></div>`;
    el.querySelector('[data-reg]').addEventListener('click', () => {
      localStorage.removeItem(tenantKey('register'));
      location.hash = '#/pos';
    });
    el.querySelector('[data-clear-failed]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Discard rejected sales?', 'They will be removed from this device.', { danger: true, confirmText: 'Discard' }))) return;
      localStorage.removeItem(tenantKey('failed'));
      device(el);
    });
  }
}

function describe(details) {
  if (!details || typeof details !== 'object') return '';
  return Object.entries(details).map(([k, v]) => {
    if (v && typeof v === 'object' && 'from' in v) return `${k}: ${v.from} → ${v.to}`;
    if (Array.isArray(v)) return `${k}: ${v.length} item(s)`;
    if (v && typeof v === 'object') return `${k}: ${JSON.stringify(v)}`;
    return `${k}: ${v}`;
  }).join(' · ');
}
