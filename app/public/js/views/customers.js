// EP-07: customer list (US-701), profile and purchase history (US-702),
// points (US-703) and marketing consent (US-704).
import { api, download } from '../api.js';
import { go } from '../app.js';
import { state, can } from '../state.js';
import { esc, money, modal, toast, errorToast, formValues, fmtDateTime, fmtDate, statusBadge } from '../ui.js';

const REASON = { earn: 'Earned', redeem: 'Used', refund: 'Refund', adjust: 'Correction' };
const SOURCE = { till: 'At the till', back_office: 'Back office', customer_request: 'Customer asked', import: 'Import' };
const contact = (c) => [c.phone, c.email].filter(Boolean).map(esc).join(' · ');

export async function render(root, [id] = []) {
  if (id) return profile(root, id);
  const loyalty = state.me.tenant.loyalty_enabled;
  let q = '';
  root.innerHTML = `
    <div class="row between"><h1>Customers</h1>
      <div class="row">${can('settings.manage') ? '<a class="btn" href="#/privacy">Privacy requests</a>' : ''}<a class="btn" href="#/campaigns">Campaigns</a><button class="btn" data-export>Export marketing list</button>
        <button class="btn primary" data-new>New customer</button></div></div>
    <div class="row" style="margin-bottom:1rem">
      <input type="search" placeholder="Search name, phone or email" data-q class="grow" aria-label="Search customers"></div>
    <div data-table><div class="empty">Loading…</div></div>`;
  const $ = (s) => root.querySelector(s);

  async function load() {
    try {
      const rows = await api(`/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`);
      $('[data-table]').innerHTML = rows.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Name</th><th>Contact</th>${loyalty ? '<th class="num">Points</th>' : ''}<th>Offers</th>
          <th>Last visit</th><th>Added</th></tr></thead>
        <tbody>${rows.map((c) => `<tr class="clickable" data-id="${c.id}">
          <td><a href="#/customers/${c.id}"><b>${esc(c.name)}</b></a></td><td>${contact(c)}</td>
          ${loyalty ? `<td class="num">${c.points_balance}</td>` : ''}
          <td>${c.marketing_consent ? statusBadge('Yes', 'ok') : '<span class="muted">No</span>'}</td>
          <td class="nowrap">${c.last_visit ? fmtDate(c.last_visit) : '<span class="muted">Never</span>'}</td>
          <td class="nowrap muted">${fmtDate(c.created_at)}</td></tr>`).join('')}</tbody></table></div>`
        : `<div class="card empty">${q ? 'No customers match.' : 'No customers yet. Add them here or at the till.'}</div>`;
    } catch (err) { errorToast(err); }
  }

  let timer;
  $('[data-q]').addEventListener('input', (e) => { clearTimeout(timer); timer = setTimeout(() => { q = e.target.value.trim(); load(); }, 250); });
  $('[data-table]').addEventListener('click', (e) => {
    const row = e.target.closest('[data-id]');
    if (row && !e.target.closest('a')) go(`customers/${row.dataset.id}`);
  });
  $('[data-new]').addEventListener('click', () => editCustomer(null, (c) => go(`customers/${c.id}`)));
  $('[data-export]').addEventListener('click', () =>
    download('/customers/export/marketing.csv', 'marketing-consenting-customers.csv').catch(errorToast));
  await load();
}

/** Create or edit; warns about a likely duplicate and lets the user go ahead anyway. */
async function editCustomer(c, done) {
  // US-306: a customer can be put on a price list (e.g. trade customers).
  const lists = c ? await api('/price-lists').catch(() => []) : [];
  modal({
    title: c ? 'Edit customer' : 'New customer',
    body: `<form class="stack" data-f>
      <label class="field"><span>Name</span><input name="name" required maxlength="120" value="${esc(c?.name || '')}"></label>
      <div class="form-grid">
        <label class="field"><span>Phone</span><input name="phone" type="tel" maxlength="40" value="${esc(c?.phone || '')}"></label>
        <label class="field"><span>Email</span><input name="email" type="email" maxlength="200" value="${esc(c?.email || '')}"></label>
      </div>
      <label class="field"><span>Notes</span><textarea name="notes" maxlength="500" rows="2">${esc(c?.notes || '')}</textarea></label>
      ${c && lists.length ? `<label class="field"><span>Prices</span><select name="price_list_id">
        <option value="">Normal prices</option>${lists.map((l) => `<option value="${l.id}" ${l.id === c.price_list_id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}
        </select></label>` : ''}
      ${c ? '' : `<label class="checkbox"><input type="checkbox" name="marketing_consent"> The customer agrees to receive offers and news</label>`}
      <div data-dupes></div><p class="error-text" data-err></p></form>`,
    foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>${c ? 'Save' : 'Add customer'}</button>`,
    onOpen: (el, close) => {
      const f = el.querySelector('[data-f]');
      const save = async (force) => {
        if (!f.reportValidity()) return;
        try {
          const body = { ...formValues(f), source: 'back_office', force };
          const out = await api(c ? `/customers/${c.id}` : '/customers', { method: c ? 'PUT' : 'POST', body });
          close();
          toast(c ? 'Saved' : `${out.name} added`, 'ok');
          done(out);
        } catch (err) {
          if (err.status === 409 && err.data?.duplicates) {
            el.querySelector('[data-dupes]').innerHTML = `<div class="banner warn stack small" style="border-radius:var(--radius)">
              <b>${esc(err.message)}:</b>
              ${err.data.duplicates.map((d) => `<div><a href="#/customers/${d.id}" data-close>${esc(d.name)}</a> <span class="muted">${contact(d)}</span></div>`).join('')}
              <div><button type="button" class="btn sm" data-force>Save anyway</button></div></div>`;
            el.querySelector('[data-force]').addEventListener('click', () => save(true));
            el.querySelectorAll('[data-dupes] a').forEach((a) => a.addEventListener('click', () => close()));
          } else {
            el.querySelector('[data-err]').textContent = err.message;
          }
        }
      };
      el.querySelector('[data-save]').addEventListener('click', () => save(false));
      f.addEventListener('submit', (e) => { e.preventDefault(); save(false); });
    },
  });
}

async function profile(root, id) {
  const loyalty = state.me.tenant.loyalty_enabled;
  root.innerHTML = '<div class="empty">Loading…</div>';
  const c = await api(`/customers/${id}`);
  const s = c.stats;
  root.innerHTML = `
    <p><a href="#/customers">← Customers</a></p>
    <div class="row between"><div><h1>${esc(c.name)}</h1><div class="muted">${contact(c)}
      ${c.price_list_name ? ` · <span class="badge">${esc(c.price_list_name)} prices</span>` : ''}</div></div>
      ${c.anonymised_at ? statusBadge(`Personal data erased ${fmtDate(c.anonymised_at)}`, '')
        : `<div class="row">${can('settings.manage') ? `<a class="btn" href="#/privacy/new/${c.id}">Privacy request</a>` : ''}
          <button class="btn" data-edit>Edit</button></div>`}</div>
    ${c.notes ? `<p class="card small">${esc(c.notes)}</p>` : ''}
    <div class="kpis">
      <div class="kpi"><div class="label">Visits</div><div class="value">${s.visits}</div></div>
      <div class="kpi"><div class="label">Spent (after refunds)</div><div class="value">${money(s.net_spent_cents)}</div></div>
      <div class="kpi"><div class="label">Average basket</div><div class="value">${money(s.avg_basket_cents)}</div></div>
      <div class="kpi"><div class="label">Last visit</div><div class="value small">${s.last_visit ? fmtDate(s.last_visit) : 'Never'}</div></div>
      ${loyalty || c.points_balance ? `<div class="kpi"><div class="label">Points</div><div class="value">${c.points_balance}</div></div>` : ''}
    </div>
    <div class="grid-2">
      <div class="card stack">
        <h2>Purchase history</h2>
        ${c.sales.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Date</th><th>Receipt</th><th>Store</th><th class="num">Items</th><th class="num">Total</th>${loyalty ? '<th class="num">Points</th>' : ''}</tr></thead>
          <tbody>${c.sales.map((x) => `<tr>
            <td class="nowrap">${fmtDateTime(x.sold_at)}</td>
            <td>${esc(x.receipt_no)}
              ${x.kind === 'refund' ? statusBadge('Refund', 'warn') : ''}</td>
            <td>${esc(x.store_name)}</td><td class="num">${x.lines}</td><td class="num">${money(x.total_cents)}</td>
            ${loyalty ? `<td class="num small">${[x.points_earned ? `+${x.points_earned}` : '', x.points_redeemed ? `−${x.points_redeemed}` : ''].filter(Boolean).join(' ') || ''}</td>` : ''}
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">No purchases yet.</div>'}
        ${c.top_products.length ? `<h3>Buys most often</h3><div class="row">${c.top_products.map((p) => `<span class="badge">${esc(p.name)} × ${p.qty}</span>`).join('')}</div>` : ''}
      </div>
      <div class="stack">
        <div class="card stack" data-consent-card>
          <div class="row between"><h2>Offers and news</h2>${c.marketing_consent ? statusBadge('Agreed', 'ok') : statusBadge('Not agreed', '')}</div>
          <p class="muted small">${c.marketing_consent
            ? `Agreed ${c.consent_updated_at ? fmtDateTime(c.consent_updated_at) : ''}. They appear on the marketing list.`
            : 'They are not on the marketing list.'}</p>
          <div class="row">${c.marketing_consent
            ? '<button class="btn danger" data-consent="0">Record withdrawal</button>'
            : '<button class="btn" data-consent="1">Record consent</button>'}</div>
          ${c.consent_history.length ? `<details><summary>History (${c.consent_history.length})</summary><ul class="small">
            ${c.consent_history.map((e) => `<li>${e.consented ? 'Agreed' : 'Withdrew'} · ${esc(SOURCE[e.source] || e.source)} ·
              ${fmtDateTime(e.created_at)}${e.recorded_by ? ` · ${esc(e.recorded_by)}` : ''}</li>`).join('')}</ul></details>` : ''}
        </div>
        ${loyalty || c.points.length ? `<div class="card stack">
          <div class="row between"><h2>Points</h2>${can('settings.manage') ? '<button class="btn sm" data-adjust>Correct balance</button>' : ''}</div>
          ${c.points.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>What</th><th class="num">Change</th><th class="num">Balance</th></tr></thead>
            <tbody>${c.points.map((p) => `<tr><td class="nowrap">${fmtDateTime(p.created_at)}</td>
              <td>${esc(REASON[p.reason] || p.reason)}${p.receipt_no ? ` · ${esc(p.receipt_no)}` : ''}${p.note ? `<div class="muted small">${esc(p.note)}</div>` : ''}</td>
              <td class="num">${p.change > 0 ? `+${p.change}` : p.change}</td><td class="num">${p.balance_after}</td></tr>`).join('')}</tbody></table></div>`
            : '<div class="empty">No points yet.</div>'}
        </div>` : ''}
      </div>
    </div>`;
  const $ = (sel) => root.querySelector(sel);
  const reload = () => profile(root, id).catch(errorToast);

  $('[data-edit]')?.addEventListener('click', () => editCustomer(c, reload));
  $('[data-consent]').addEventListener('click', (e) => {
    const consented = e.target.dataset.consent === '1';
    modal({
      title: consented ? 'Record consent' : 'Record withdrawal',
      body: `<form class="stack" data-f>
        <p>${consented ? `Only record this if ${esc(c.name)} has said yes to receiving offers and news.`
          : `${esc(c.name)} will be taken off the marketing list straight away.`}</p>
        <label class="field"><span>How did they tell you?</span><select name="source">
          <option value="customer_request">They asked (in person, phone or email)</option>
          <option value="back_office">Other</option></select></label></form>`,
      foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" data-go>${consented ? 'Record consent' : 'Record withdrawal'}</button>`,
      onOpen: (el, close) => el.querySelector('[data-go]').addEventListener('click', async () => {
        try {
          await api(`/customers/${id}/consent`, { method: 'POST', body: { consented, source: el.querySelector('[name=source]').value } });
          close();
          toast(consented ? 'Consent recorded' : 'Withdrawal recorded', 'ok');
          reload();
        } catch (err) { errorToast(err); }
      }),
    });
  });
  $('[data-adjust]')?.addEventListener('click', () => modal({
    title: 'Correct points balance',
    body: `<form class="stack" data-f>
      <p class="muted small">Current balance: <b>${c.points_balance}</b>. Use a minus sign to remove points.</p>
      <label class="field"><span>Points to add or remove</span><input type="number" name="change" step="1" required></label>
      <label class="field"><span>Reason</span><input name="note" required maxlength="200" placeholder="e.g. Points missed on a sale"></label>
      <p class="error-text" data-err></p></form>`,
    foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-go>Save</button>',
    onOpen: (el, close) => el.querySelector('[data-go]').addEventListener('click', async () => {
      const f = el.querySelector('[data-f]');
      if (!f.reportValidity()) return;
      try {
        const v = formValues(f);
        await api(`/customers/${id}/points`, { method: 'POST', body: { change: Number(v.change), note: v.note } });
        close();
        toast('Points corrected', 'ok');
        reload();
      } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
    }),
  }));
}
