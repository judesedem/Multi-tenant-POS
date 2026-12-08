// Business profile, stores & registers, billing, audit log, this device.
import { api, download, queuedSales, failedSales, discardFailedSales } from '../api.js';
import { storeBackend } from '../localStore.js';
import { loadMe } from '../app.js';
import { state, can, currentRegister, tenantKey, storeName } from '../state.js';
import { accountingTab } from './accounting.js';
import { ecommerceTab } from './ecommerce.js';
import { domainsTab } from './domains.js';
import { ssoTab } from './ssoSettings.js';
import { dataRegionTab } from './dataRegion.js';
import { cardTerminalsTab } from './cardTerminals.js';
import { hardwareTab } from './hardwareSettings.js';
import { esc, money, fmtDate, fmtDateTime, modal, toast, errorToast, formValues, statusBadge, confirmDialog } from '../ui.js';

export async function render(root) {
  const t = state.me.tenant;
  const sections = [];
  if (can('settings.manage')) {
    sections.push(['profile', 'Business profile'], ['stores', 'Stores & registers'], ['loyalty', 'Loyalty']);
    // US-1304: flagged features only show when the business has them.
    if (state.me.features?.public_api !== false) sections.push(['apikeys', 'API keys']);
    if (state.me.features?.webhooks !== false) sections.push(['webhooks', 'Webhooks']);
    sections.push(['cards', 'Card terminals'], ['accounting', 'Accounting'], ['ecommerce', 'Online store']);
    if (state.me.features?.custom_domains) sections.push(['domains', 'Custom domain']);
    if (state.me.features?.sso && !state.me.user.store_ids) sections.push(['sso', 'Single sign-on']);
    if (!state.me.user.store_ids) sections.push(['region', 'Data region']);
  }
  if (can('billing.manage')) sections.push(['billing', 'Plan & billing']);
  if (state.me.user.role === 'owner' && !state.me.impersonation) sections.push(['data', 'Your data & account']);
  // US-106: a closed business only has this tab.
  if (t.closed_at) sections.splice(0, sections.length, ['data', 'Your data & account']);
  if (can('audit.view')) sections.push(['audit', 'Audit log']);
  sections.push(['hardware', 'Hardware'], ['device', 'This device']);

  root.innerHTML = `<h1>Settings</h1>
    <div class="chips" style="margin-bottom:1rem">${sections.map(([k, l], i) => `<button class="chip ${i ? '' : 'active'}" data-tab="${k}">${l}</button>`).join('')}</div>
    <div data-body></div>`;
  const body = root.querySelector('[data-body]');
  const tabs = { profile, stores, loyalty, apikeys, webhooks, accounting: accountingTab, ecommerce: ecommerceTab, domains: domainsTab, sso: ssoTab, region: dataRegionTab, cards: cardTerminalsTab, hardware: hardwareTab, billing, audit, device, data };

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
      <label class="field"><span>Number and date format (e.g. en-GH, fr-FR; empty: the device's)</span>
        <input type="text" name="locale" maxlength="35" value="${esc(t.locale || '')}" style="max-width:10rem"></label>
      <label class="field"><span>Logo for receipts (PNG or JPEG, up to 100 KB)</span><input type="file" data-logo accept="image/png,image/jpeg"></label>
      ${t.logo ? `<div class="row"><img src="${esc(t.logo)}" alt="Current logo" style="max-height:48px"><label class="checkbox"><input type="checkbox" data-nologo> Remove logo</label></div>` : ''}
      <label class="field"><span>Address</span><input type="text" name="address" value="${esc(t.address)}"></label>
      <label class="field"><span>Receipt header</span><input type="text" name="receipt_header" value="${esc(t.receipt_header)}"></label>
      <label class="field"><span>Receipt footer</span><input type="text" name="receipt_footer" value="${esc(t.receipt_footer)}"></label>
      <p class="muted small">The currency cannot change after the first sale.</p>
      <label class="field"><span>Flag a cash drawer difference larger than (${esc(t.currency)})</span>
        <input type="text" inputmode="decimal" name="cash_variance_threshold" value="${((t.cash_variance_threshold_cents || 0) / 100).toFixed(2)}" style="max-width:10rem"></label>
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
        const body = formValues(e.target);
        const file = e.target.querySelector('[data-logo]').files[0];
        if (e.target.querySelector('[data-nologo]')?.checked) body.logo = '';
        if (file) {
          body.logo = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error('The file could not be read'));
            reader.readAsDataURL(file);
          });
        }
        await api('/tenant', { method: 'PUT', body });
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

  // ---------------------------------------------------------------- webhooks (US-1002)
  async function webhooks(el) {
    const { endpoints, events } = await api('/webhook-endpoints');
    const DELIVERY = { succeeded: ['Delivered', 'ok'], pending: ['Retrying', 'warn'], failed: ['Failed', 'danger'] };
    el.innerHTML = `<div class="card stack">
      <div class="row between"><h2>Webhooks</h2><button class="btn primary" data-new>Add endpoint</button></div>
      <p class="muted small">TillCloud sends a signed HTTPS POST to your URL when something happens, so your systems can react straight away.
        Failed deliveries are retried for up to a day. Check the <code>X-TillCloud-Signature</code> header with your endpoint's
        signing secret: <code>t=&lt;time&gt;,v1=HMAC-SHA256(secret, "&lt;time&gt;.&lt;body&gt;")</code>.</p>
      ${endpoints.length ? `<div class="table-wrap"><table>
        <thead><tr><th>URL</th><th>Events</th><th>Status</th><th>Last delivered</th><th></th></tr></thead>
        <tbody>${endpoints.map((w) => `<tr>
          <td><code class="small" style="word-break:break-all">${esc(w.url)}</code>${w.description ? `<div class="muted small">${esc(w.description)}</div>` : ''}</td>
          <td class="small">${w.events.map((x) => `<span class="badge">${esc(x)}</span>`).join(' ')}</td>
          <td>${w.active ? statusBadge('On', 'ok') : statusBadge('Off', '')}
            ${w.failed_count ? `<div class="small text-danger">${w.failed_count} failed</div>` : ''}
            ${w.pending_count ? `<div class="small text-warn">${w.pending_count} waiting</div>` : ''}</td>
          <td class="nowrap">${w.last_delivered_at ? fmtDateTime(w.last_delivered_at) : '<span class="muted">Never</span>'}</td>
          <td class="nowrap"><button class="btn sm" data-log="${w.id}">Deliveries</button> <button class="btn sm" data-test="${w.id}">Send test</button>
            <button class="btn sm" data-edit="${w.id}">Edit</button> <button class="btn sm danger" data-del="${w.id}">Delete</button></td></tr>`).join('')}</tbody></table></div>`
        : '<div class="empty">No webhooks yet.</div>'}</div>`;

    const form = (w = {}) => `<form class="stack" data-f>
      <label class="field"><span>Endpoint URL</span><input name="url" type="url" required maxlength="500" placeholder="https://example.com/hooks/tillcloud" value="${esc(w.url || '')}"></label>
      <label class="field"><span>Description</span><input name="description" maxlength="200" value="${esc(w.description || '')}"></label>
      <div><b>Send these events</b></div>
      ${events.map((e) => `<label class="checkbox"><input type="checkbox" name="ev" value="${e.key}" ${(w.events || []).includes(e.key) ? 'checked' : ''}>
        <code>${esc(e.key)}</code> <span class="muted small">${esc(e.label)}</span></label>`).join('')}
      ${w.id ? `<label class="checkbox"><input type="checkbox" name="active" ${w.active ? 'checked' : ''}> On</label>` : ''}
      <p class="error-text" data-err></p></form>`;
    const read = (f) => ({ url: f.url.value.trim(), description: f.description.value,
      events: [...f.querySelectorAll('[name=ev]:checked')].map((x) => x.value), active: f.active ? f.active.checked : true });

    el.querySelector('[data-new]').addEventListener('click', () => modal({
      title: 'Add webhook endpoint', body: form(),
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Add</button>',
      onOpen: (m, close) => m.querySelector('[data-ok]').addEventListener('click', async () => {
        const f = m.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          const r = await api('/webhook-endpoints', { method: 'POST', body: read(f) });
          close();
          modal({
            title: 'Your signing secret',
            body: `<div class="stack"><p>Use this to check that webhooks really come from TillCloud. It is only shown now.</p>
              <span class="secret" style="word-break:break-all">${esc(r.secret)}</span><button class="btn" data-copy>Copy</button></div>`,
            foot: '<button class="btn primary" data-close>Done</button>',
            onOpen: (k) => k.querySelector('[data-copy]').addEventListener('click', async () => {
              try { await navigator.clipboard.writeText(r.secret); toast('Copied', 'ok'); } catch { toast('Copy is not available here', 'error'); }
            }),
          }).done.then(() => webhooks(el));
        } catch (err) { m.querySelector('[data-err]').textContent = err.message; }
      }),
    }));
    el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      const w = endpoints.find((x) => x.id === b.dataset.edit);
      modal({
        title: 'Edit webhook endpoint', body: form(w),
        foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Save</button>',
        onOpen: (m, close) => m.querySelector('[data-ok]').addEventListener('click', async () => {
          const f = m.querySelector('[data-f]');
          if (!f.reportValidity()) return;
          try { await api(`/webhook-endpoints/${w.id}`, { method: 'PUT', body: read(f) }); close(); toast('Saved', 'ok'); webhooks(el); }
          catch (err) { m.querySelector('[data-err]').textContent = err.message; }
        }),
      });
    }));
    el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!(await confirmDialog('Delete this webhook?', 'Its delivery history is deleted too.', { confirmText: 'Delete', danger: true }))) return;
      try { await api(`/webhook-endpoints/${b.dataset.del}`, { method: 'DELETE' }); toast('Deleted', 'ok'); webhooks(el); } catch (err) { errorToast(err); }
    }));
    el.querySelectorAll('[data-test]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const d = await api(`/webhook-endpoints/${b.dataset.test}/test`, { method: 'POST' });
        if (d.status === 'succeeded') toast(`Test delivered (HTTP ${d.last_status_code}, ${d.last_duration_ms} ms)`, 'ok');
        else toast(`Test not delivered: ${d.last_error}`, 'error');
        webhooks(el);
      } catch (err) { errorToast(err); b.disabled = false; }
    }));
    el.querySelectorAll('[data-log]').forEach((b) => b.addEventListener('click', async () => {
      const showLog = async (m) => {
        const rows = await api(`/webhook-endpoints/${b.dataset.log}/deliveries`);
        m.querySelector('[data-log-body]').innerHTML = rows.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Event</th><th>Created</th><th>Status</th><th class="num">Tries</th><th>Last answer</th><th></th></tr></thead>
          <tbody>${rows.map((d) => `<tr>
            <td><code>${esc(d.event_type)}</code></td><td class="nowrap">${fmtDateTime(d.created_at)}</td>
            <td>${statusBadge(...DELIVERY[d.status])}${d.status === 'pending' && d.attempts ? `<div class="muted small">next ${fmtDateTime(d.next_attempt_at)}</div>` : ''}</td>
            <td class="num">${d.attempts}</td>
            <td class="small">${d.last_status_code ? `HTTP ${d.last_status_code}` : ''} ${esc(d.last_error)}${d.last_duration_ms != null ? ` <span class="muted">${d.last_duration_ms} ms</span>` : ''}</td>
            <td>${d.status !== 'succeeded' ? `<button class="btn sm" data-retry="${d.id}">Send again</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
          : '<div class="empty">Nothing sent yet.</div>';
        m.querySelectorAll('[data-retry]').forEach((r) => r.addEventListener('click', async () => {
          r.disabled = true;
          try {
            const d = await api(`/webhook-endpoints/deliveries/${r.dataset.retry}/retry`, { method: 'POST' });
            toast(d.status === 'succeeded' ? 'Delivered' : `Not delivered: ${d.last_error}`, d.status === 'succeeded' ? 'ok' : 'error');
            showLog(m);
          } catch (err) { errorToast(err); r.disabled = false; }
        }));
      };
      modal({
        title: 'Recent deliveries', wide: true, body: '<div data-log-body><div class="empty">Loading…</div></div>',
        foot: '<button class="btn primary" data-close>Close</button>',
        onOpen: (m) => showLog(m).catch(errorToast),
      }).done.then(() => webhooks(el));
    }));
  }

  // ---------------------------------------------------------------- stores & registers (US-301)
  async function stores(el) {
    const [data, lists] = await Promise.all([api('/stores'), api('/price-lists')]);
    el.innerHTML = `<div class="row end" style="margin-bottom:1rem">
        <a class="btn" href="#/registers">Register status</a><button class="btn" data-add-store>Add store</button><button class="btn primary" data-add-reg>Add register</button></div>
      <div class="grid-2">${data.stores.map((s) => `<div class="card"><h2>${esc(s.name)}</h2><p class="muted small">${esc(s.address)}${s.timezone ? ` · ${esc(s.timezone)}` : ''}</p>
        <button class="btn sm" data-store-edit="${s.id}" style="margin-bottom:.75rem">Time zone and tax rules</button>
        <label class="field" style="margin-bottom:.75rem"><span>Prices</span><select data-store-list="${s.id}">
          <option value="">Normal prices</option>${lists.map((l) => `<option value="${l.id}" ${l.id === s.price_list_id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}
        </select></label>
        <table><tbody>${data.registers.filter((r) => r.store_id === s.id).map((r) => `<tr><td>${esc(r.name)}</td>
          <td class="muted small">${r.id === currentRegister()?.id ? 'this device' : ''}</td></tr>`).join('') || '<tr><td class="muted">No registers</td></tr>'}</tbody></table></div>`).join('')}</div>`;
    // US-301
    el.querySelectorAll('[data-store-edit]').forEach((b) => b.addEventListener('click', () => {
      const s = data.stores.find((x) => x.id === b.dataset.storeEdit);
      const rate = (r) => `${esc(r.name)} ${Number((r.rate * 100).toFixed(2))}%`;
      modal({
        title: s.name,
        body: `<form class="stack" data-f>
          <label class="field"><span>Time zone</span><select name="timezone"><option value="">Same as the business</option>
            ${Intl.supportedValuesOf('timeZone').map((z) => `<option ${z === s.timezone ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
          <p class="muted small">Tax in this store: charge a different rate from the product's own.</p>
          ${data.tax_rates.map((r) => `<label class="field"><span>Products at ${rate(r)} are charged</span><select data-rule="${r.id}">
            <option value="">${rate(r)} (unchanged)</option>
            ${data.tax_rates.filter((x) => x.id !== r.id).map((x) => `<option value="${x.id}" ${data.tax_rules.some((u) => u.store_id === s.id && u.tax_rate_id === r.id && u.applied_tax_rate_id === x.id) ? 'selected' : ''}>${rate(x)}</option>`).join('')}</select></label>`).join('')}
          <p class="error-text" data-err></p></form>`,
        foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Save</button>',
        onOpen: (m, close) => m.querySelector('[data-ok]').addEventListener('click', async () => {
          const tax_rules = [...m.querySelectorAll('[data-rule]')].filter((x) => x.value).map((x) => ({ tax_rate_id: x.dataset.rule, applied_tax_rate_id: x.value }));
          try {
            await api(`/stores/${s.id}`, { method: 'PUT', body: { timezone: m.querySelector('[name=timezone]').value, tax_rules } });
            close(); await loadMe(); toast('Store updated', 'ok'); stores(el);
          } catch (err) { m.querySelector('[data-err]').textContent = err.message; }
        }),
      });
    }));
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
    const t = b.tenant;
    const status = t.subscription_status;
    const current = b.plans.find((p) => p.code === t.plan_code);
    const paying = status === 'active';
    const usd = (c) => money(c, 'USD');
    const KIND = { new: 'New subscription', renewal: 'Renewal', proration: 'Plan change' };
    el.innerHTML = `
      <div class="card"><div class="row between"><div>
        <h2>Current plan: ${esc(current?.name)}</h2>
        <p class="muted">${status === 'trialing' ? `Free trial ends ${esc(fmtDate(t.trial_ends_at))}`
          : paying && t.cancel_at_period_end ? `Cancelled: your plan stays active until ${esc(fmtDate(t.current_period_end))}, then ends`
          : paying ? `Renews ${esc(fmtDate(t.current_period_end))} for ${usd(current.price_cents)}`
          : status === 'past_due' ? 'Your last payment failed. Pay the unpaid invoice below to avoid suspension.'
          : `Status: ${esc(status.replace('_', ' '))}`}</p></div>
        ${statusBadge(t.cancel_at_period_end ? 'ending' : status.replace('_', ' '), status === 'active' && !t.cancel_at_period_end ? 'ok' : status === 'trialing' ? 'brand' : status === 'active' ? 'warn' : 'danger')}</div>
        <p class="small">Using ${b.usage.stores} store(s), ${b.usage.registers} register(s), ${b.usage.users} staff.
          ${t.account_credit_cents ? `<b>Account credit: ${usd(t.account_credit_cents)}</b>, used on your next invoices.` : ''}</p>
        ${paying ? `<div class="row">${t.cancel_at_period_end ? '<button class="btn primary" data-resume>Keep my subscription</button>'
          : '<button class="btn danger" data-cancel>Cancel subscription</button>'}</div>` : ''}</div>
      <div class="kpis" style="margin-top:1rem">${b.plans.map((p) => {
        const label = !paying ? 'Subscribe' : p.price_cents > current.price_cents ? 'Upgrade' : 'Downgrade';
        return `<div class="kpi">
        <div class="label">${esc(p.name)}</div><div class="value">${usd(p.price_cents)}<span class="muted small"> / month</span></div>
        <p class="small">Up to ${p.max_stores} store(s), ${p.max_registers} registers, ${p.max_users} staff</p>
        ${p.code === t.plan_code && paying ? statusBadge('current plan', 'ok')
          : `<button class="btn ${p.code === t.plan_code || label === 'Upgrade' ? 'primary' : ''} block" data-plan="${p.code}">${label}</button>`}
      </div>`;
      }).join('')}</div>
      <p class="muted small">Changing plan part way through a month is prorated by the days left: upgrades are charged the difference now,
        downgrades leave the difference as credit. Demo mode: payment is simulated and no card is charged.</p>
      <h2 style="margin-top:1rem">Invoices</h2>
      ${b.invoices.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>For</th><th>Period</th><th>Reference</th><th class="num">Amount</th><th>Status</th></tr></thead>
        <tbody>${b.invoices.map((i) => `<tr><td class="nowrap">${esc(fmtDate(i.created_at))}</td>
          <td>${esc(KIND[i.kind] || i.kind)} · ${esc(b.plans.find((p) => p.code === i.plan_code)?.name || i.plan_code)}
            ${i.lines.length > 1 || i.credit_applied_cents ? `<div class="muted small">${i.lines.map((l) => `${esc(l.description)}: ${usd(l.amount_cents)}`).join('<br>')}
              ${i.credit_applied_cents ? `<br>Credit used: −${usd(i.credit_applied_cents)}` : ''}</div>` : ''}</td>
          <td class="nowrap">${esc(i.period_start)} – ${esc(i.period_end)}</td>
          <td class="muted small">${esc(i.reference)}</td><td class="num">${usd(i.amount_cents)}</td>
          <td>${statusBadge(i.status === 'failed' ? 'unpaid' : i.status, i.status === 'paid' ? 'ok' : 'danger')}
            ${i.status === 'failed' ? `<div class="muted small">${esc(i.last_error)}${i.next_retry_at ? ` · retry ${esc(fmtDate(i.next_retry_at))}` : ''}</div>
              <button class="btn sm primary" data-pay="${i.id}" style="margin-top:.25rem">Pay ${usd(i.amount_cents)} now</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No invoices yet.</p>'}`;

    el.querySelectorAll('[data-plan]').forEach((btn) => btn.addEventListener('click', async () => {
      let pv;
      try { pv = await api(`/billing/preview?plan_code=${encodeURIComponent(btn.dataset.plan)}`); } catch (err) { errorToast(err); return; }
      const title = { new: `Subscribe to ${pv.plan_name}`, upgrade: `Upgrade to ${pv.plan_name}`, downgrade: `Downgrade to ${pv.plan_name}` }[pv.kind];
      modal({
        title,
        body: pv.blocked.length ? `<div class="banner warn" style="border-radius:var(--radius)"><b>You cannot move to ${esc(pv.plan_name)} yet.</b>
            <ul>${pv.blocked.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></div>`
          : `<table><tbody>${pv.lines.map((l) => `<tr><td>${esc(l.description)}</td><td class="num">${usd(l.amount_cents)}</td></tr>`).join('')}
            ${pv.credit_applied_cents ? `<tr><td>Account credit used</td><td class="num">−${usd(pv.credit_applied_cents)}</td></tr>` : ''}
            <tr><td><b>Charged now</b></td><td class="num"><b>${usd(pv.amount_due_cents)}</b></td></tr>
            ${pv.credit_added_cents ? `<tr><td>Added to your account credit</td><td class="num">${usd(pv.credit_added_cents)}</td></tr>` : ''}</tbody></table>
            <p class="small muted">${pv.kind === 'new' ? `Then ${usd(pv.lines[0].amount_cents)} each month from ${esc(fmtDate(pv.period_end))}.`
              : `Your billing date stays the same; from ${esc(fmtDate(pv.period_end))} you pay the ${esc(pv.plan_name)} price.`}</p>`,
        foot: `<button class="btn" data-close>${pv.blocked.length ? 'Close' : 'Cancel'}</button>
          ${pv.blocked.length ? '' : `<button class="btn primary" data-ok>${pv.amount_due_cents ? `Pay ${usd(pv.amount_due_cents)}` : 'Confirm'}</button>`}`,
        onOpen: (m, close) => m.querySelector('[data-ok]')?.addEventListener('click', async () => {
          try {
            await api('/billing/subscribe', { method: 'POST', body: { plan_code: pv.plan_code } });
            close();
            await loadMe();
            toast(`You are now on ${pv.plan_name}`, 'ok');
            location.reload();
          } catch (err) { errorToast(err); }
        }),
      });
    }));
    el.querySelectorAll('[data-pay]').forEach((btn) => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/billing/invoices/${btn.dataset.pay}/pay`, { method: 'POST' });
        await loadMe();
        toast('Payment received. Thank you!', 'ok');
        location.reload();
      } catch (err) { errorToast(err); btn.disabled = false; }
    }));
    el.querySelector('[data-cancel]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Cancel your subscription?', `You keep ${current.name} until ${fmtDate(t.current_period_end)} and are not charged again. You can change your mind until then.`,
        { confirmText: 'Cancel subscription', danger: true }))) return;
      try { await api('/billing/cancel', { method: 'POST' }); toast('Subscription will end at the end of the period', 'ok'); billing(el); } catch (err) { errorToast(err); }
    });
    el.querySelector('[data-resume]')?.addEventListener('click', async () => {
      try { await api('/billing/resume', { method: 'POST' }); toast('Your subscription will continue', 'ok'); billing(el); } catch (err) { errorToast(err); }
    });
  }

  // ---------------------------------------------------------------- your data & closing (US-106)
  async function data(el) {
    const closed = Boolean(t.closed_at);
    el.innerHTML = `<div class="stack" style="max-width:760px">
      ${closed ? `<div class="banner danger" style="border-radius:var(--radius)"><b>This business is closed.</b> Staff cannot sign in and nothing is charged.
        It will be permanently deleted on <b>${esc(fmtDate(t.deletion_due_at))}</b>. Download your data before then, or reopen it.
        <div style="margin-top:.5rem"><button class="btn primary" data-reopen>Reopen ${esc(t.name)}</button></div></div>` : ''}
      <div class="card stack">
        <h2>Download all your data</h2>
        <p class="small">Everything in ${esc(t.name)}: products, stock, customers, sales, payments, staff, settings and the activity log.
          Passwords, PINs and secret keys are left out. You can do this as often as you like.</p>
        <div class="row"><button class="btn" data-export="json">Download as JSON</button>
          <button class="btn" data-export="csv">Download as CSV files (zip)</button></div>
      </div>
      ${closed ? '' : `<div class="card stack" style="border-color:var(--danger)">
        <h2>Close this business</h2>
        <p class="small">Staff are signed out and can no longer sign in, the subscription is cancelled, and nothing more is charged.
          For 30 days owners can still sign in to download the data or reopen the business. After that, the business and all its data
          are permanently deleted and cannot be recovered.</p>
        <button class="btn danger" data-close-account>Close business…</button></div>`}</div>`;
    el.querySelectorAll('[data-export]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      const fmt = b.dataset.export;
      try {
        await download(`/account/export?format=${fmt}`, `${t.slug}-${new Date().toISOString().slice(0, 10)}${fmt === 'csv' ? '-csv.zip' : '.json'}`);
      } catch (err) { errorToast(err); } finally { b.disabled = false; }
    }));
    el.querySelector('[data-reopen]')?.addEventListener('click', async () => {
      try { await api('/account/reopen', { method: 'POST' }); toast(`${t.name} is open again`, 'ok'); location.hash = '#/settings'; location.reload(); }
      catch (err) { errorToast(err); }
    });
    el.querySelector('[data-close-account]')?.addEventListener('click', () => modal({
      title: `Close ${t.name}?`,
      body: `<form class="stack" data-f>
        <p>This signs everyone out and starts a 30-day countdown to permanent deletion. Download your data first if you need it.</p>
        <label class="field"><span>Why are you leaving? (optional)</span><textarea name="reason" rows="2" maxlength="500"></textarea></label>
        <label class="field"><span>Type the business ID <b>${esc(t.slug)}</b> to confirm</span><input name="slug" autocomplete="off" required></label>
        <label class="field"><span>Your password</span><input name="password" type="password" autocomplete="current-password" required></label>
        <p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Keep my business</button><button class="btn danger" data-ok>Close business</button>',
      onOpen: (m, close) => m.querySelector('[data-ok]').addEventListener('click', async () => {
        const f = m.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          await api('/account/close', { method: 'POST', body: { confirm_slug: f.slug.value, password: f.password.value, reason: f.reason.value } });
          close();
          toast('Business closed', 'ok');
          location.hash = '#/settings';
          location.reload();
        } catch (err) { m.querySelector('[data-err]').textContent = err.message; }
      }),
    }));
  }

  // ---------------------------------------------------------------- audit (US-1201)
  async function audit(el) {
    const [rows, ledger] = await Promise.all([api('/audit?limit=300'), can('reports.view') ? api('/sales/ledger/verify').catch(() => null) : null]);
    // TE-02: the sales ledger's own check: unbroken hash chain, every sale recorded, totals agree.
    const ledgerCard = ledger ? `<div class="card row" style="margin-bottom:1rem;align-items:center;gap:1rem">
        ${ledger.ok ? '<span class="badge ok">Sales ledger verified</span>' : '<span class="badge danger">Sales ledger check failed</span>'}
        <span class="small muted">${ledger.events} events in an unbroken hash chain${ledger.bad_hash || ledger.broken_links ? ` (broken from event ${ledger.first_bad_seq})` : ''};
          net sales ${money(ledger.ledger_net_cents)} in the ledger and ${money(ledger.sales_net_cents)} in sales${ledger.sales_missing_events ? `; ${ledger.sales_missing_events} sales missing` : ''}.</span></div>` : '';
    el.innerHTML = `${ledgerCard}<p class="muted small">Every price change, refund, void, discount approval, cash movement, staff and settings change. Entries cannot be edited or deleted.</p>
      <form class="row" data-af style="align-items:flex-end;margin-bottom:.75rem">
        <label class="field"><span>Search</span><input type="search" name="q" maxlength="100" placeholder="Receipt, amount, name…"></label>
        <label class="field"><span>Who</span><input name="actor" maxlength="100"></label>
        <label class="field"><span>Action starts with</span><input name="action" maxlength="100" placeholder="sale."></label>
        <label class="field"><span>From</span><input type="date" name="from"></label>
        <label class="field"><span>To</span><input type="date" name="to"></label>
        <button class="btn">Search</button></form>
      <div class="table-wrap"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead>
      <tbody data-rows></tbody></table></div>`;
    const draw = (list) => {
      el.querySelector('[data-rows]').innerHTML = list.length ? list.map((r) => `<tr><td style="white-space:nowrap">${esc(fmtDateTime(r.created_at))}</td><td>${esc(r.actor_name)}</td>
        <td><code>${esc(r.action)}</code></td><td class="small muted">${esc(describe(r.details))}</td></tr>`).join('') : '<tr><td colspan="4" class="muted">Nothing matches.</td></tr>';
    };
    draw(rows);
    el.querySelector('[data-af]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const qs = new URLSearchParams([...new FormData(e.target)].filter(([, v]) => v));
      try { draw(await api(`/audit?limit=300&${qs}`)); } catch (err) { errorToast(err); }
    });
  }

  // ---------------------------------------------------------------- device
  async function device(el) {
    const reg = currentRegister();
    const q = queuedSales();
    const failed = failedSales();
    el.innerHTML = `<div class="card stack" style="max-width:640px">
      <p><b>Register:</b> ${reg ? `${esc(reg.name)} (${esc(storeName(reg.store_id))})` : 'not chosen'}</p>
      <p><b>Connection:</b> ${state.online ? 'online' : 'offline'} · <b>Sales waiting to sync:</b> ${q.length} · <b>Rejected offline sales:</b> ${failed.length}</p>
      <p class="small muted">Offline data is kept in ${storeBackend() === 'indexeddb' ? 'this browser\'s database (IndexedDB)' : storeBackend() === 'localstorage' ? 'browser local storage (IndexedDB is unavailable here)' : 'memory only: it is lost if the page is closed'}.</p>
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
      await discardFailedSales();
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
