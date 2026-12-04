// US-605: stock counts. Start a full or cycle count, enter quantities on a
// tablet (scan or type) or from a printed sheet, then review the variance
// report and complete the count to correct stock.
import { api, download } from '../api.js';
import { state, currentRegister } from '../state.js';
import { esc, money, modal, toast, errorToast, formValues, fmtDateTime, confirmDialog } from '../ui.js';
import { helpLink } from '../help.js';

const STATUS = { counting: ['In progress', 'warn'], completed: ['Completed', 'ok'], cancelled: ['Cancelled', ''] };

export async function render(root, [id] = []) {
  if (id) return detail(root, id);
  const stores = state.me.stores;
  let storeId = currentRegister()?.store_id || stores[0]?.id;
  root.innerHTML = `
    <div class="row between"><h1>Stock counts ${helpLink('stock-counts', 'How counts work')}</h1>
      <div class="row">
        ${stores.length > 1 ? `<label class="field"><span class="sr-only">Store</span><select data-store>
          ${stores.map((s) => `<option value="${s.id}" ${s.id === storeId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>` : ''}
        <a class="btn" href="#/inventory">Inventory</a>
        <button class="btn primary" data-new>Start a count</button>
      </div>
    </div>
    <div data-list><div class="empty">Loading…</div></div>`;
  const $ = (s) => root.querySelector(s);

  async function load() {
    try {
      const rows = await api(`/stock-counts?store_id=${storeId}`);
      $('[data-list]').innerHTML = rows.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Count</th><th>Kind</th><th>Status</th><th class="num">Counted</th><th>Started</th><th>Completed</th></tr></thead>
        <tbody>${rows.map((r) => `<tr class="clickable" data-open="${r.id}">
          <td><b>${esc(r.name)}</b>${r.blind ? ' <span class="badge">Blind</span>' : ''}</td>
          <td>${r.kind === 'full' ? 'Full' : 'Cycle'}</td>
          <td><span class="badge ${STATUS[r.status][1]}">${STATUS[r.status][0]}</span></td>
          <td class="num">${r.counted} / ${r.lines}</td>
          <td class="nowrap">${fmtDateTime(r.started_at)}<div class="muted small">${esc(r.started_by_name || '')}</div></td>
          <td class="nowrap">${fmtDateTime(r.completed_at)}<div class="muted small">${esc(r.completed_by_name || '')}</div></td></tr>`).join('')}
        </tbody></table></div>`
        : '<div class="card empty">No stock counts yet. Start a full count of everything, or a cycle count of one category.</div>';
    } catch (err) {
      errorToast(err);
    }
  }

  async function start() {
    const cats = await api('/categories').catch(() => []);
    modal({
      title: 'Start a stock count',
      body: `<form data-f class="stack">
        <label class="field"><span>Name</span><input name="name" maxlength="80" placeholder="e.g. Month-end count"></label>
        <fieldset class="field"><legend>What to count</legend>
          <label class="radio"><input type="radio" name="kind" value="full" checked> Full count: every stocked product in this store</label>
          <label class="radio"><input type="radio" name="kind" value="cycle"> Cycle count: one category</label>
        </fieldset>
        <label class="field" data-cat hidden><span>Category</span><select name="category_id">
          ${cats.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></label>
        <label class="checkbox"><input type="checkbox" name="blind" checked> Blind count: hide expected quantities while counting</label>
        <p class="error" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-go>Start count</button>',
      onOpen: (el, close) => {
        const f = el.querySelector('[data-f]');
        f.addEventListener('change', () => { el.querySelector('[data-cat]').hidden = f.kind.value !== 'cycle'; });
        el.querySelector('[data-go]').addEventListener('click', async () => {
          const v = formValues(f);
          try {
            const c = await api('/stock-counts', { method: 'POST', body: {
              store_id: storeId, name: v.name, kind: f.kind.value, blind: f.blind.checked,
              category_id: f.kind.value === 'cycle' ? v.category_id : undefined } });
            close();
            location.hash = `#/stock-counts/${c.id}`;
          } catch (err) {
            el.querySelector('[data-err]').textContent = err.message;
          }
        });
      },
    });
  }

  $('[data-store]')?.addEventListener('change', (e) => { storeId = e.target.value; load(); });
  $('[data-new]').addEventListener('click', start);
  $('[data-list]').addEventListener('click', (e) => {
    const r = e.target.closest('[data-open]');
    if (r) location.hash = `#/stock-counts/${r.dataset.open}`;
  });
  await load();
}

async function detail(root, id) {
  let count = null;
  let q = '';
  let show = 'all';
  const $ = (s) => root.querySelector(s);

  async function load() {
    try {
      count = await api(`/stock-counts/${id}`);
      draw();
    } catch (err) {
      errorToast(err);
    }
  }

  function draw() {
    const open = count.status === 'counting';
    const reveal = count.items[0] && 'expected_qty' in count.items[0];
    const items = count.items.filter((i) => (!q || `${i.label} ${i.sku} ${i.barcode || ''}`.toLowerCase().includes(q))
      && (show === 'all' || (show === 'todo' ? i.counted_qty == null : i.counted_qty != null)));
    root.innerHTML = `
      <div class="row between"><div><a href="#/stock-counts" class="muted small">← Stock counts</a>
        <h1>${esc(count.name)} <span class="badge ${STATUS[count.status][1]}">${STATUS[count.status][0]}</span></h1>
        <p class="muted">${esc(count.store_name)} · ${count.kind === 'full' ? 'Full count' : 'Cycle count'}${count.blind ? ' · blind' : ''}
          · ${count.counted} of ${count.lines} counted</p></div>
        <div class="row">
          <button class="btn" data-sheet>Print count sheet</button>
          <button class="btn" data-report>Variance report</button>
          ${open ? '<button class="btn danger" data-cancel>Cancel count</button><button class="btn primary" data-complete>Complete count</button>' : ''}
        </div></div>
      ${open ? `<form class="card row" data-scan>
        <input name="code" class="grow" placeholder="Scan a barcode or type a SKU to add 1" autocomplete="off" autofocus>
        <button class="btn">Add</button></form>` : ''}
      <div class="row" style="margin:1rem 0">
        <input type="search" placeholder="Filter products" data-q class="grow" value="${esc(q)}">
        <select data-show><option value="all">All</option><option value="todo" ${show === 'todo' ? 'selected' : ''}>Not counted</option>
          <option value="done" ${show === 'done' ? 'selected' : ''}>Counted</option></select>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Product</th><th>SKU</th><th>Category</th>${reveal ? '<th class="num">Expected</th>' : ''}
          <th class="num">Counted</th>${reveal ? '<th class="num">Variance</th><th class="num">Value</th>' : ''}</tr></thead>
        <tbody>${items.map((i) => `<tr>
          <td><b>${esc(i.label)}</b></td><td>${esc(i.sku)}</td><td>${esc(i.category)}</td>
          ${reveal ? `<td class="num">${i.expected_qty}</td>` : ''}
          <td class="num">${open ? `<input type="number" min="0" step="1" inputmode="numeric" class="qty" data-qty="${i.product_id}"
            value="${i.counted_qty ?? ''}" aria-label="Counted quantity of ${esc(i.label)}">` : (i.counted_qty ?? '<span class="muted">—</span>')}</td>
          ${reveal ? `<td class="num ${i.variance < 0 ? 'text-danger' : ''}">${i.variance == null ? '' : `${i.variance > 0 ? '+' : ''}${i.variance}`}</td>
            <td class="num ${i.value_cents < 0 ? 'text-danger' : ''}">${i.value_cents == null ? '' : money(i.value_cents)}</td>` : ''}</tr>`).join('')}
        </tbody></table></div>`;
    bind();
  }

  async function save(lines) {
    try {
      await api(`/stock-counts/${id}/lines`, { method: 'PUT', body: { lines } });
      await load();
    } catch (err) {
      errorToast(err);
    }
  }

  async function report() {
    const r = await api(`/stock-counts/${id}/report`);
    const t = r.totals;
    const rows = r.rows.filter((x) => x.variance);
    modal({
      title: `Variance report: ${count.name}`,
      wide: true,
      body: `<div class="kpis">
        <div class="kpi"><div class="label">Accuracy</div><div class="value">${t.accuracy_pct == null ? '—' : `${t.accuracy_pct}%`}</div></div>
        <div class="kpi"><div class="label">Shrinkage</div><div class="value text-danger">${money(-t.shrinkage_cents)}</div><div class="muted small">${t.units_short} units short</div></div>
        <div class="kpi"><div class="label">Overage</div><div class="value">${money(t.overage_cents)}</div><div class="muted small">${t.units_over} units over</div></div>
        <div class="kpi"><div class="label">Net value impact</div><div class="value ${t.net_value_cents < 0 ? 'text-danger' : ''}">${money(t.net_value_cents)}</div></div>
      </div>
      <p class="muted">${t.counted_lines} counted, ${t.uncounted_lines} not counted, ${t.lines_with_variance} with a difference. Values at cost.</p>
      ${rows.length ? `<div class="table-wrap"><table><thead><tr><th>Product</th><th class="num">Expected</th><th class="num">Counted</th>
        <th class="num">Variance</th><th class="num">Value</th></tr></thead><tbody>
        ${rows.map((x) => `<tr><td>${esc(x.label)}</td><td class="num">${x.expected_qty}</td><td class="num">${x.counted_qty}</td>
          <td class="num ${x.variance < 0 ? 'text-danger' : ''}">${x.variance > 0 ? '+' : ''}${x.variance}</td>
          <td class="num ${x.value_cents < 0 ? 'text-danger' : ''}">${money(x.value_cents)}</td></tr>`).join('')}</tbody></table></div>`
        : '<div class="empty">No differences so far.</div>'}`,
      foot: '<button class="btn" data-csv>Download CSV</button><button class="btn primary" data-close>Close</button>',
      onOpen: (el) => el.querySelector('[data-csv]').addEventListener('click', () =>
        download(`/stock-counts/${id}/report?format=csv&all=1`, `stock-count-variance-${id.slice(0, 8)}.csv`).catch(errorToast)),
    });
  }

  function complete() {
    const left = count.lines - count.counted;
    modal({
      title: 'Complete count',
      body: `<form data-f class="stack"><p>Stock will be corrected to the counted quantities. ${left
        ? `${left} product${left === 1 ? ' has' : 's have'} not been counted.` : 'Everything has been counted.'}</p>
        ${left ? `<label class="radio"><input type="radio" name="uncounted" value="unchanged" checked> Leave uncounted products unchanged</label>
          ${count.kind === 'full' ? '<label class="radio"><input type="radio" name="uncounted" value="zero"> Set uncounted products to zero (none found)</label>' : ''}` : ''}
        <p class="error" data-err></p></form>`,
      foot: '<button class="btn" data-close>Back</button><button class="btn primary" data-go>Complete and correct stock</button>',
      onOpen: (el, close) => el.querySelector('[data-go]').addEventListener('click', async () => {
        const uncounted = el.querySelector('[name=uncounted]:checked')?.value || 'unchanged';
        try {
          const r = await api(`/stock-counts/${id}/complete`, { method: 'POST', body: { uncounted } });
          close();
          toast(`Count completed. Net value impact ${money(r.totals.net_value_cents)}`, 'ok');
          await load();
        } catch (err) {
          el.querySelector('[data-err]').textContent = err.message;
        }
      }),
    });
  }

  function bind() {
    $('[data-scan]')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const code = e.target.code.value.trim();
      if (code) save([{ barcode: code, qty: 1, mode: 'add' }]);
    });
    root.querySelectorAll('[data-qty]').forEach((inp) => inp.addEventListener('change', () => {
      if (inp.value !== '') save([{ product_id: inp.dataset.qty, qty: Number(inp.value) }]);
    }));
    $('[data-q]').addEventListener('input', (e) => { q = e.target.value.trim().toLowerCase(); draw(); $('[data-q]').focus(); });
    $('[data-show]').addEventListener('change', (e) => { show = e.target.value; draw(); });
    $('[data-sheet]').addEventListener('click', () => download(`/stock-counts/${id}/sheet`, `count-sheet-${id.slice(0, 8)}.pdf`).catch(errorToast));
    $('[data-report]').addEventListener('click', () => report().catch(errorToast));
    $('[data-complete]')?.addEventListener('click', complete);
    $('[data-cancel]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Cancel count', 'Cancel this count? Stock is not changed.', { confirmText: 'Cancel count', danger: true }))) return;
      try {
        await api(`/stock-counts/${id}/cancel`, { method: 'POST' });
        await load();
      } catch (err) {
        errorToast(err);
      }
    });
  }

  root.innerHTML = '<div class="empty">Loading…</div>';
  await load();
}
