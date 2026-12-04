// US-306: price lists (wholesale, airport store, staff prices…). A store or a
// customer is put on a list in Settings or on the customer's page.
import { api } from '../api.js';
import { go } from '../app.js';
import { esc, money, fromCents, modal, toast, errorToast, formValues, confirmDialog } from '../ui.js';

export async function render(root, [id] = []) {
  if (id) return editor(root, id);
  const lists = await api('/price-lists');
  root.innerHTML = `
    <p><a href="#/products">← Products</a></p>
    <div class="row between"><h1>Price lists</h1><button class="btn primary" data-new>New price list</button></div>
    <p class="muted">Sell the same products at different prices: for a store (set it in Settings → Stores) or for
      customers such as trade buyers (set it on the customer's page). Products not on a list sell at their normal price.
      If both apply, the customer's list wins.</p>
    ${lists.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Name</th><th class="num">Products priced</th><th>Used by stores</th><th class="num">Customers</th></tr></thead>
      <tbody>${lists.map((l) => `<tr class="clickable" data-id="${l.id}">
        <td><a href="#/price-lists/${l.id}"><b>${esc(l.name)}</b></a><div class="muted small">${esc(l.description)}</div></td>
        <td class="num">${l.items}</td><td>${l.stores.map(esc).join(', ') || '<span class="muted">None</span>'}</td>
        <td class="num">${l.customers}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="card empty">No price lists yet.</div>'}`;
  root.querySelector('tbody')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-id]');
    if (row && !e.target.closest('a')) go(`price-lists/${row.dataset.id}`);
  });
  root.querySelector('[data-new]').addEventListener('click', () => editList(null, (l) => go(`price-lists/${l.id}`)));
}

function editList(list, done) {
  modal({
    title: list ? 'Rename price list' : 'New price list',
    body: `<form class="stack" data-f>
      <label class="field"><span>Name</span><input name="name" required maxlength="80" value="${esc(list?.name || '')}" placeholder="e.g. Wholesale"></label>
      <label class="field"><span>Description</span><input name="description" maxlength="300" value="${esc(list?.description || '')}"></label>
      <p class="error-text" data-err></p></form>`,
    foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>${list ? 'Save' : 'Create'}</button>`,
    onOpen: (el, close) => {
      const f = el.querySelector('[data-f]');
      const save = async () => {
        if (!f.reportValidity()) return;
        try {
          const out = await api(list ? `/price-lists/${list.id}` : '/price-lists', { method: list ? 'PUT' : 'POST', body: formValues(f) });
          close();
          done(out);
        } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
      };
      el.querySelector('[data-save]').addEventListener('click', save);
      f.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    },
  });
}

async function editor(root, id) {
  const list = await api(`/price-lists/${id}/items`);
  let q = '';
  // Prices typed but not saved yet, by product id ('' means "take off the list").
  const edits = new Map();
  const current = (it) => (edits.has(it.product_id) ? edits.get(it.product_id)
    : it.list_price_cents == null ? '' : fromCents(it.list_price_cents));

  root.innerHTML = `
    <p><a href="#/price-lists">← Price lists</a></p>
    <div class="row between"><div><h1>${esc(list.name)}</h1><div class="muted">${esc(list.description)}</div></div>
      <div class="row"><button class="btn" data-rename>Rename</button><button class="btn danger" data-delete>Delete</button></div></div>
    <div class="row" style="margin-bottom:1rem">
      <input type="search" placeholder="Search products" data-q class="grow" aria-label="Search products">
      <label class="field row" style="gap:.4rem"><span class="small">Fill shown products at</span>
        <input type="number" data-pct min="0" max="100" step="0.5" style="width:5.5rem" placeholder="10"><span class="small">% off normal</span></label>
      <button class="btn" data-fill>Fill</button>
      <button class="btn" data-clear>Clear shown</button>
    </div>
    <div data-table></div>
    <div class="row end" style="margin-top:1rem"><span class="muted small" data-dirty></span>
      <button class="btn primary" data-save>Save prices</button></div>`;
  const $ = (s) => root.querySelector(s);
  const shown = () => list.items.filter((it) => !q || `${it.name} ${it.variant_name || ''} ${it.sku}`.toLowerCase().includes(q));

  function draw() {
    const rows = shown();
    $('[data-table]').innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>Product</th><th>SKU</th><th class="num">Cost</th><th class="num">Normal price</th><th class="num">Price on this list</th><th class="num">Margin</th></tr></thead>
      <tbody>${rows.map((it) => {
        const v = current(it);
        const cents = v === '' ? null : Math.round(Number(v) * 100);
        const margin = cents ? Math.round(((cents - it.cost_cents) / cents) * 100) : null;
        return `<tr>
          <td><b>${esc(it.name)}</b>${it.variant_name ? ` <span class="badge">${esc(it.variant_name)}</span>` : ''}
            <div class="muted small">${esc(it.category_name || '')}</div></td>
          <td>${esc(it.sku)}</td><td class="num muted">${it.cost_cents ? money(it.cost_cents) : '—'}</td>
          <td class="num">${money(it.price_cents)}</td>
          <td class="num"><input type="text" inputmode="decimal" data-pid="${it.product_id}" value="${esc(v)}" placeholder="Normal"
            style="width:7rem;text-align:right" aria-label="Price for ${esc(it.name)}"></td>
          <td class="num ${margin != null && margin < 0 ? 'text-danger' : 'muted'}">${margin == null ? '' : `${margin}%`}</td></tr>`;
      }).join('') || '<tr><td colspan="6" class="empty">No products match.</td></tr>'}</tbody></table></div>`;
    $('[data-dirty]').textContent = edits.size ? `${edits.size} unsaved change${edits.size === 1 ? '' : 's'}` : '';
  }

  $('[data-table]').addEventListener('change', (e) => {
    const input = e.target.closest('[data-pid]');
    if (!input) return;
    const v = input.value.trim();
    if (v !== '' && !(Number(v) >= 0)) { toast('Enter a price like 12.50, or leave it empty', 'error'); return; }
    edits.set(input.dataset.pid, v === '' ? '' : Number(v).toFixed(2));
    draw();
  });
  $('[data-q]').addEventListener('input', (e) => { q = e.target.value.trim().toLowerCase(); draw(); });
  $('[data-fill]').addEventListener('click', () => {
    const pct = Number($('[data-pct]').value);
    if (!(pct >= 0 && pct <= 100)) return toast('Enter a percentage between 0 and 100', 'error');
    for (const it of shown()) edits.set(it.product_id, fromCents(Math.round(it.price_cents * (1 - pct / 100))));
    draw();
  });
  $('[data-clear]').addEventListener('click', () => {
    for (const it of shown()) if (current(it) !== '') edits.set(it.product_id, '');
    draw();
  });
  $('[data-save]').addEventListener('click', async () => {
    if (!edits.size) return toast('Nothing to save');
    try {
      const r = await api(`/price-lists/${id}/items`, { method: 'PUT',
        body: { items: [...edits].map(([product_id, price]) => ({ product_id, price })) } });
      toast(`Saved: ${r.set} price${r.set === 1 ? '' : 's'} set${r.removed ? `, ${r.removed} removed` : ''}`, 'ok');
      editor(root, id).catch(errorToast);
    } catch (err) { errorToast(err); }
  });
  $('[data-rename]').addEventListener('click', () => editList(list, () => editor(root, id).catch(errorToast)));
  $('[data-delete]').addEventListener('click', async () => {
    if (!(await confirmDialog(`Delete ${list.name}?`, 'Stores and customers on this list go back to normal prices. Past sales are not changed.',
      { confirmText: 'Delete', danger: true }))) return;
    try {
      await api(`/price-lists/${id}`, { method: 'DELETE' });
      toast('Price list deleted', 'ok');
      go('price-lists');
    } catch (err) { errorToast(err); }
  });
  draw();
}
