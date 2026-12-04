// US-1402: store catalog. The central catalog with each store's own prices
// and menu, within head office's rules, and the history of every change.
import { api } from '../api.js';
import { state } from '../state.js';
import { esc, money, toCents, fromCents, errorToast, toast, modal, confirmDialog, fmtDateTime, statusBadge } from '../ui.js';
import { helpLink } from '../help.js';

const MODE_TEXT = {
  off: 'Stores use the central catalog as it is.',
  price: 'Stores may set their own prices.',
  price_and_menu: 'Stores may set their own prices and take items off their menu.',
};
const pct = (p) => (p == null ? '' : `${p > 0 ? '+' : ''}${p}%`);
const label = (r) => (r.variant_name ? `${r.name} (${r.variant_name})` : r.name);

export async function render(root) {
  const stores = state.me.stores;
  const limited = Boolean(state.me.user.store_ids);
  const canRules = !limited && state.me.permissions.includes('settings.manage');
  const canEdit = state.me.permissions.includes('products.manage');
  let storeId = sessionStorage.getItem('storeCatalogStore');
  if (!stores.some((s) => s.id === storeId)) storeId = stores[0]?.id;
  let tab = 'store';
  let filter = '';
  let data = null;

  root.innerHTML = `<div class="row between"><h1>Store catalog ${helpLink('store-catalog', 'How store prices work')}</h1>
      <div class="row">${canRules ? '<button class="btn" data-rules>Head office rules</button>' : ''}</div></div>
    <p class="muted" data-mode></p>
    <div class="chips" data-tabs role="tablist">
      <button class="chip" data-tab="store" role="tab">By store</button>
      ${limited ? '' : '<button class="chip" data-tab="overview" role="tab">All overrides</button>'}
      <button class="chip" data-tab="history" role="tab">History</button>
    </div>
    <div data-body style="margin-top:1rem"><div class="empty">Loading…</div></div>`;
  const $ = (q) => root.querySelector(q);

  function tabs() {
    root.querySelectorAll('[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
      b.setAttribute('aria-selected', b.dataset.tab === tab);
    });
  }

  async function load() {
    tabs();
    try {
      if (tab === 'store') return drawStore(data = await api(`/store-catalog?store_id=${storeId}`));
      if (tab === 'overview') return drawOverview(await api('/store-catalog/overview'));
      return drawHistory(await api(`/store-catalog/history${storeId && limited ? `?store_id=${storeId}` : ''}`));
    } catch (err) {
      errorToast(err);
    }
  }

  function storePicker() {
    return stores.length > 1 ? `<label class="field inline">Store <select data-store>${stores.map((s) =>
      `<option value="${s.id}" ${s.id === storeId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>` : '';
  }

  function drawStore(d) {
    $('[data-mode]').textContent = `${MODE_TEXT[d.rules.mode]}${d.rules.max_pct != null && d.rules.mode !== 'off'
      ? ` Store prices must stay within ${d.rules.max_pct}% of the central price.` : ''}`;
    const rows = d.rows.filter((r) => !filter || label(r).toLowerCase().includes(filter) || r.sku.toLowerCase().includes(filter));
    const sm = d.summary;
    $('[data-body]').innerHTML = `
      <div class="row between" style="flex-wrap:wrap;gap:.5rem">
        <div class="row">${storePicker()}<input type="search" placeholder="Search products" data-q value="${esc(filter)}" aria-label="Search products"></div>
        ${canEdit && sm.overridden ? '<button class="btn danger sm" data-reset>Reset this store to central</button>' : ''}
      </div>
      <p class="muted small">${sm.overridden ? `${sm.price} with a store price, ${sm.hidden} off the menu` : 'No overrides: this store sells the central catalog as it is.'}
        ${sm.out_of_range ? ` · <span class="text-warn">${sm.out_of_range} outside the allowed range since the central price changed</span>` : ''}</p>
      <div class="table-wrap"><table><thead><tr><th>Product</th><th>SKU</th><th class="num">Central price</th><th class="num">Store price</th>
        <th class="num">Difference</th><th>On the menu</th><th>Reason</th><th>Changed</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr class="${r.overridden ? 'highlight' : ''}">
          <td>${esc(label(r))}<div class="muted small">${esc(r.category_name || '')}</div></td><td class="small">${esc(r.sku)}</td>
          <td class="num">${money(r.central_price_cents)}</td>
          <td class="num">${r.store_price_cents == null ? '<span class="muted">central</span>' : `<strong>${money(r.store_price_cents)}</strong>`}</td>
          <td class="num ${r.out_of_range ? 'text-warn' : ''}">${pct(r.diff_pct)}${r.out_of_range ? ' ⚠' : ''}</td>
          <td>${r.available ? statusBadge('Yes', 'ok') : statusBadge('Off the menu', 'warn')}</td>
          <td class="small">${esc(r.reason || '')}</td>
          <td class="small muted">${r.updated_at ? `${fmtDateTime(r.updated_at)}<br>${esc(r.updated_by_name || '')}` : ''}</td>
          <td class="row">${canEdit && (d.can_edit || r.overridden) ? `<button class="btn sm" data-edit="${r.id}">${r.overridden ? 'Change' : 'Override'}</button>` : ''}
            <button class="btn ghost sm" data-hist="${r.id}" aria-label="History of ${esc(label(r))}">History</button></td></tr>`).join('')
          || '<tr><td colspan="9" class="empty">No products match.</td></tr>'}
      </tbody></table></div>`;
  }

  function drawOverview(d) {
    $('[data-mode]').textContent = MODE_TEXT[d.rules.mode];
    $('[data-body]').innerHTML = d.rows.length ? `<div class="table-wrap"><table><thead><tr><th>Store</th><th>Product</th>
      <th class="num">Central</th><th class="num">Store</th><th class="num">Difference</th><th>Menu</th><th>Reason</th><th>By</th></tr></thead><tbody>
      ${d.rows.map((r) => `<tr><td>${esc(r.store_name)}</td><td>${esc(label(r))}</td><td class="num">${money(r.central_price_cents)}</td>
        <td class="num">${r.store_price_cents == null ? '<span class="muted">central</span>' : money(r.store_price_cents)}</td>
        <td class="num ${r.out_of_range ? 'text-warn' : ''}">${pct(r.diff_pct)}${r.out_of_range ? ' ⚠' : ''}</td>
        <td>${r.available ? 'On' : statusBadge('Off', 'warn')}</td><td class="small">${esc(r.reason)}</td>
        <td class="small muted">${esc(r.updated_by_name || '')}<br>${fmtDateTime(r.updated_at)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">No store has changed the central catalog.</div>';
  }

  const eventText = (e) => {
    if (e.action !== 'set') return e.action === 'reset' ? 'Reset to central' : 'Back to central';
    const parts = [];
    if (e.new_price_cents !== e.old_price_cents) parts.push(e.new_price_cents == null ? 'central price' : `price ${money(e.new_price_cents)}`);
    if (e.new_available !== (e.old_available ?? true)) parts.push(e.new_available ? 'back on the menu' : 'off the menu');
    return parts.join(', ') || 'Updated';
  };

  function historyTable(rows) {
    return rows.length ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>Store</th><th>Product</th><th>Change</th>
      <th class="num">Central then</th><th>Reason</th><th>By</th></tr></thead><tbody>
      ${rows.map((e) => `<tr><td class="small">${fmtDateTime(e.created_at)}</td><td>${esc(e.store_name)}</td>
        <td>${esc(e.variant_name ? `${e.product_name} (${e.variant_name})` : e.product_name)}</td><td>${esc(eventText(e))}</td>
        <td class="num">${money(e.central_price_cents)}</td><td class="small">${esc(e.reason)}</td><td class="small">${esc(e.actor_name)}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">No changes yet.</div>';
  }

  function drawHistory(rows) {
    $('[data-body]').innerHTML = `<p class="muted small">Every store price and menu change, kept permanently.</p>${historyTable(rows)}`;
  }

  function edit(r) {
    const allowMenu = data.rules.mode === 'price_and_menu' || !r.available;
    const allowPrice = data.rules.mode !== 'off';
    const store = stores.find((s) => s.id === storeId)?.name || 'this store';
    modal({
      title: `${label(r)} at ${store}`,
      body: `<form data-f class="stack">
        <p class="muted">Central price ${money(r.central_price_cents)}${data.rules.max_pct != null && allowPrice
          ? ` · allowed ${money(Math.ceil(r.central_price_cents * (1 - data.rules.max_pct / 100)))}–${money(Math.floor(r.central_price_cents * (1 + data.rules.max_pct / 100)))}` : ''}</p>
        ${allowPrice ? `<label class="field">Store price <input name="price" inputmode="decimal" placeholder="${fromCents(r.central_price_cents)}"
          value="${r.store_price_cents == null ? '' : fromCents(r.store_price_cents)}"><span class="muted small">Leave empty to use the central price.</span></label>` : ''}
        ${allowMenu ? `<label class="checkbox"><input type="checkbox" name="available" ${r.available ? 'checked' : ''}> On the menu in ${esc(store)}</label>` : ''}
        <label class="field">Reason <input name="reason" maxlength="300" required value="" placeholder="e.g. local competition, supplier shortage"></label>
        <p class="error" data-err></p></form>`,
      foot: `${r.overridden ? '<button class="btn" data-clear>Back to central</button>' : ''}<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>`,
      onOpen: (el, close) => {
        const send = async (body) => {
          try {
            await api(`/store-catalog/${storeId}/${r.id}`, { method: 'PUT', body: { ...body, reason: el.querySelector('[name=reason]').value } });
            close();
            toast('Saved', 'ok');
            await load();
          } catch (err) {
            el.querySelector('[data-err]').textContent = err.message;
          }
        };
        el.querySelector('[data-save]').addEventListener('click', () => {
          const price = el.querySelector('[name=price]')?.value.trim();
          const box = el.querySelector('[name=available]');
          send({ price_cents: price === undefined ? undefined : price === '' ? null : toCents(price), available: box ? box.checked : undefined });
        });
        el.querySelector('[data-clear]')?.addEventListener('click', () => send({ price_cents: null, available: true }));
      },
    });
  }

  async function history(productId) {
    const rows = await api(`/store-catalog/history?product_id=${productId}`);
    modal({ title: 'Store price and menu history', wide: true, body: historyTable(rows), foot: '<button class="btn primary" data-close>Close</button>' });
  }

  async function rules() {
    const r = await api('/store-catalog/rules');
    modal({
      title: 'Head office rules',
      body: `<form data-f class="stack">
        ${Object.entries(MODE_TEXT).map(([k, v]) => `<label class="radio"><input type="radio" name="mode" value="${k}" ${r.mode === k ? 'checked' : ''}> ${v}</label>`).join('')}
        <label class="field">Largest difference from the central price (%)
          <input name="max_pct" type="number" min="0" max="500" step="1" value="${r.max_pct ?? ''}" placeholder="No limit"></label>
        <p class="muted small">Existing overrides stay until they are changed; those outside a new limit are flagged.</p>
        <p class="error" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save rules</button>',
      onOpen: (el, close) => el.querySelector('[data-save]').addEventListener('click', async () => {
        try {
          await api('/store-catalog/rules', { method: 'PUT', body: {
            mode: el.querySelector('[name=mode]:checked').value, max_pct: el.querySelector('[name=max_pct]').value } });
          close();
          toast('Rules saved', 'ok');
          await load();
        } catch (err) {
          el.querySelector('[data-err]').textContent = err.message;
        }
      }),
    });
  }

  root.addEventListener('click', async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.tab) { tab = t.dataset.tab; await load(); }
    else if (t.dataset.edit) edit(data.rows.find((r) => r.id === t.dataset.edit));
    else if (t.dataset.hist) history(t.dataset.hist).catch(errorToast);
    else if (t.hasAttribute('data-rules')) rules().catch(errorToast);
    else if (t.hasAttribute('data-reset')) {
      const store = stores.find((s) => s.id === storeId)?.name;
      if (!await confirmDialog('Reset to central', `Every store price and menu change at ${store} will be removed. The history is kept.`,
        { confirmText: 'Reset', danger: true })) return;
      try {
        const r = await api(`/store-catalog/${storeId}/reset`, { method: 'POST', body: {} });
        toast(`${r.reset} override${r.reset === 1 ? '' : 's'} removed`, 'ok');
        await load();
      } catch (err) { errorToast(err); }
    }
  });
  root.addEventListener('change', (e) => {
    if (e.target.matches('[data-store]')) {
      storeId = e.target.value;
      sessionStorage.setItem('storeCatalogStore', storeId);
      load();
    }
  });
  root.addEventListener('input', (e) => {
    if (e.target.matches('[data-q]') && data) {
      filter = e.target.value.toLowerCase();
      const pos = e.target.selectionStart;
      drawStore(data);
      const q = $('[data-q]');
      q.focus();
      q.setSelectionRange(pos, pos);
    }
  });
  await load();
}
