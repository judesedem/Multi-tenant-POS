// Catalog management (US-302, US-303, US-304, US-307).
import { api } from '../api.js';
import { esc, money, fromCents, modal, toast, errorToast, formValues, statusBadge } from '../ui.js';
import { state, currentRegister } from '../state.js';

export async function render(root) {
  // Stock shown is for this device's store (or the first store).
  const stockStore = currentRegister()?.store_id || state.me.stores[0]?.id;
  const productsUrl = `/products?all=1${stockStore ? `&store_id=${stockStore}` : ''}`;
  let [products, categories, taxes] = await Promise.all([api(productsUrl), api('/categories'), api('/tax-rates')]);
  let filter = '';

  root.innerHTML = `
    <div class="row between"><h1>Products</h1>
      <div class="row"><a class="btn" href="#/modifiers">Modifiers</a><a class="btn" href="#/price-lists">Price lists</a><button class="btn" data-import>Import CSV</button><button class="btn primary" data-add>Add product</button></div></div>
    <div class="row" style="margin-bottom:1rem"><input type="search" placeholder="Search name, SKU or barcode" data-q class="grow"></div>
    <div data-table></div>
    <div class="grid-2" style="margin-top:1.5rem">
      <div class="card"><div class="row between"><h2>Categories</h2><button class="btn sm" data-add-cat>Add</button></div><div data-cats></div></div>
      <div class="card"><div class="row between"><h2>Tax rates</h2><button class="btn sm" data-add-tax>Add</button></div><div data-taxes></div></div>
    </div>`;
  const $ = (s) => root.querySelector(s);

  async function reload() {
    [products, categories, taxes] = await Promise.all([api(productsUrl), api('/categories'), api('/tax-rates')]);
    draw();
  }

  function draw() {
    const q = filter.toLowerCase();
    const parents = new Set(products.filter((p) => p.parent_id).map((p) => p.parent_id));
    const rows = products.filter((p) => !parents.has(p.id))
      .filter((p) => !q || `${p.name} ${p.variant_name} ${p.sku} ${p.barcode || ''}`.toLowerCase().includes(q));
    $('[data-table]').innerHTML = rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Product</th><th>SKU</th><th>Barcode</th><th>Category</th><th>Tax</th><th class="num">Cost</th><th class="num">Price</th><th class="num">Margin</th><th class="num" title="On hand at ${esc(state.me.stores.find((x) => x.id === stockStore)?.name || '')}">Stock</th><th></th></tr></thead>
      <tbody>${rows.map((p) => {
        const exTax = p.tax_inclusive ? Math.round(p.price_cents / (1 + Number(p.tax_rate || 0))) : p.price_cents;
        const margin = exTax ? Math.round(((exTax - p.cost_cents) / exTax) * 100) : 0;
        return `<tr class="clickable" data-id="${p.id}">
          <td><b>${esc(p.name)}</b>${p.variant_name ? ` <span class="badge">${esc(p.variant_name)}</span>` : ''}</td>
          <td>${esc(p.sku)}</td><td class="muted">${esc(p.barcode || '')}</td>
          <td>${esc(p.category_name || '')}</td><td class="muted small">${esc(p.tax_name || '')}</td>
          <td class="num">${money(p.cost_cents)}</td><td class="num"><b>${money(p.price_cents)}</b></td>
          <td class="num">${margin}%</td>
          <td class="num">${p.stock_qty == null ? '<span class="muted small">not tracked</span>'
            : p.reorder_point != null && p.stock_qty <= p.reorder_point ? `<b class="text-warn">${p.stock_qty}</b>` : p.stock_qty}</td>
          <td>${p.active ? '' : statusBadge('inactive', 'warn')}</td></tr>`;
      }).join('')}</tbody></table></div>` : '<div class="card empty">No products yet. Add one or import a CSV.</div>';
    $('[data-cats]').innerHTML = categories.map((c) => `<span class="badge" style="border-left:4px solid ${esc(c.color)};margin:.2rem">${esc(c.name)}</span>`).join('') || '<p class="muted">None</p>';
    $('[data-taxes]').innerHTML = `<table><tbody>${taxes.map((t) => `<tr><td>${esc(t.name)} ${t.is_default ? statusBadge('default', 'brand') : ''}</td>
      <td class="num">${(Number(t.rate) * 100).toFixed(3).replace(/\.?0+$/, '')}%</td><td>${t.inclusive ? 'included in price' : 'added at till'}</td></tr>`).join('')}</tbody></table>`;
  }

  function editor(p = null) {
    const parentOptions = products.filter((x) => !x.parent_id && x.id !== p?.id);
    modal({
      title: p ? 'Edit product' : 'Add product',
      wide: true,
      body: `<form class="stack" data-f>
        <div class="form-grid">
          <label class="field"><span>Name</span><input type="text" name="name" required value="${esc(p?.name)}"></label>
          <label class="field"><span>Variant (size, colour…)</span><input type="text" name="variant_name" value="${esc(p?.variant_name)}"></label>
          <label class="field"><span>SKU</span><input type="text" name="sku" required value="${esc(p?.sku)}"></label>
          <label class="field"><span>Barcode</span><input type="text" name="barcode" value="${esc(p?.barcode)}"></label>
          <label class="field"><span>Price</span><input type="text" inputmode="decimal" name="price" required value="${p ? fromCents(p.price_cents) : ''}"></label>
          <label class="field"><span>Cost</span><input type="text" inputmode="decimal" name="cost" value="${p ? fromCents(p.cost_cents) : ''}"></label>
          <label class="field"><span>Category</span><select name="category_id"><option value="">None</option>
            ${categories.map((c) => `<option value="${c.id}" ${p?.category_id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
          <label class="field"><span>Tax</span><select name="tax_rate_id">
            ${taxes.map((t) => `<option value="${t.id}" ${(p ? p.tax_rate_id === t.id : t.is_default) ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
          <label class="field"><span>Variant of</span><select name="parent_id"><option value="">Not a variant</option>
            ${parentOptions.map((x) => `<option value="${x.id}" ${p?.parent_id === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
        </div>
        <label class="checkbox"><input type="checkbox" name="active" ${p?.active === false ? '' : 'checked'}> Available for sale</label>
        <fieldset class="fieldset stack">
          <legend>Stock</legend>
          <label class="checkbox"><input type="checkbox" name="track_stock" ${p?.track_stock === false ? '' : 'checked'}>
            Track stock for this product (turn off for services and made-to-order items)</label>
          <div class="form-grid" data-stock-fields>
            ${p ? '' : `<label class="field"><span>Opening stock</span><input type="number" name="opening_stock" min="0" step="1" placeholder="0"></label>
            <label class="field"><span>Counted into store</span><select name="store_id">
              ${state.me.stores.map((x) => `<option value="${x.id}" ${x.id === stockStore ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>`}
            <label class="field"><span>Reorder point (alert at or below)</span><input type="number" name="reorder_point" min="0" step="1" value="${p?.reorder_point ?? ''}"></label>
            <label class="field"><span>Usual reorder quantity</span><input type="number" name="reorder_qty" min="1" step="1" value="${p?.reorder_qty ?? ''}"></label>
          </div>
          ${p ? '<p class="muted small">To change the quantity on hand, use <a href="#/inventory">Inventory</a> so the change is recorded with a reason.</p>' : ''}
        </fieldset>
        <p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>',
      onOpen: (el, close) => {
        const track = el.querySelector('[name=track_stock]');
        const toggle = () => el.querySelector('[data-stock-fields]').classList.toggle('hidden', !track.checked);
        track.addEventListener('change', toggle);
        toggle();
        el.querySelector('[data-save]').addEventListener('click', async () => {
        const f = el.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          const body = formValues(f);
          if (p) await api(`/products/${p.id}`, { method: 'PUT', body });
          else await api('/products', { method: 'POST', body });
          close();
          toast('Product saved', 'ok');
          reload();
        } catch (err) {
          el.querySelector('[data-err]').textContent = err.message;
        }
      });
      },
    });
  }

  function importer() {
    modal({
      title: 'Import products from CSV',
      wide: true,
      body: `<div class="stack">
        <p class="muted small">Columns: <code>name, sku, price</code> (required) and <code>cost, barcode, category, variant, stock, reorder_point</code> (optional).
          Rows with an existing SKU update that product. <code>stock</code> is the count on hand in your first store;
          products without it are not stock-tracked.</p>
        <input type="file" accept=".csv,text/csv" data-file>
        <textarea data-csv placeholder="name,sku,price,cost,barcode,category&#10;Bottled Water 500ml,WAT-500,4.00,2.50,6001234567890,Drinks"></textarea>
        <div data-result></div></div>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn" data-check>Check file</button><button class="btn primary" data-run>Import</button>',
      onOpen: (el) => {
        const ta = el.querySelector('[data-csv]');
        el.querySelector('[data-file]').addEventListener('change', async (e) => {
          const file = e.target.files[0];
          if (file) ta.value = await file.text();
        });
        const run = async (dry) => {
          try {
            const r = await api('/products/import', { method: 'POST', body: { csv: ta.value, dry_run: dry } });
            el.querySelector('[data-result]').innerHTML = `
              <div class="card ${r.errors.length ? '' : ''}">
                <b>${dry ? 'Check' : 'Import'} result:</b> ${r.rows} row(s)${dry ? '' : `, ${r.created} created, ${r.updated} updated`}, ${r.errors.length} with errors.
                ${r.errors.length ? `<ul class="small">${r.errors.slice(0, 50).map((x) => `<li>Line ${x.line}: ${esc(x.errors.join('; '))}</li>`).join('')}</ul>` : ''}
              </div>`;
            if (!dry) reload();
          } catch (err) { errorToast(err); }
        };
        el.querySelector('[data-check]').addEventListener('click', () => run(true));
        el.querySelector('[data-run]').addEventListener('click', () => run(false));
      },
    });
  }

  $('[data-q]').addEventListener('input', (e) => { filter = e.target.value; draw(); });
  $('[data-add]').addEventListener('click', () => editor());
  $('[data-import]').addEventListener('click', importer);
  $('[data-table]').addEventListener('click', (e) => {
    const row = e.target.closest('[data-id]');
    if (row) editor(products.find((p) => p.id === row.dataset.id));
  });
  $('[data-add-cat]').addEventListener('click', () => {
    modal({
      title: 'Add category',
      body: `<form class="form-grid" data-f><label class="field"><span>Name</span><input type="text" name="name" required></label>
        <label class="field"><span>Colour</span><input type="color" name="color" value="#0b6e4f"></label></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Add</button>',
      onOpen: (el, close) => el.querySelector('[data-ok]').addEventListener('click', async () => {
        try { await api('/categories', { method: 'POST', body: formValues(el.querySelector('[data-f]')) }); close(); reload(); } catch (err) { errorToast(err); }
      }),
    });
  });
  $('[data-add-tax]').addEventListener('click', () => {
    modal({
      title: 'Add tax rate',
      body: `<form class="stack" data-f><div class="form-grid"><label class="field"><span>Name</span><input type="text" name="name" required></label>
        <label class="field"><span>Rate (%)</span><input type="number" name="rate_pct" min="0" max="99" step="0.001" required></label></div>
        <label class="checkbox"><input type="checkbox" name="inclusive"> Included in prices</label>
        <label class="checkbox"><input type="checkbox" name="is_default"> Default for new products</label></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Add</button>',
      onOpen: (el, close) => el.querySelector('[data-ok]').addEventListener('click', async () => {
        try { await api('/tax-rates', { method: 'POST', body: formValues(el.querySelector('[data-f]')) }); close(); reload(); } catch (err) { errorToast(err); }
      }),
    });
  });
  draw();
}
