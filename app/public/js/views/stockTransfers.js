// US-606: stock transfers between stores: draft, dispatch (stock is then in
// transit and not sellable), receive (with any shortfall noted) or cancel.
import { api } from '../api.js';
import { state, currentRegister } from '../state.js';
import { esc, money, modal, toast, errorToast, fmtDateTime, confirmDialog } from '../ui.js';
import { helpLink } from '../help.js';

const STATUS = { draft: ['Draft', ''], in_transit: ['In transit', 'warn'], received: ['Received', 'ok'], cancelled: ['Cancelled', ''] };
const label = (p) => (p.variant_name ? `${p.name} (${p.variant_name})` : p.name);

export async function render(root, [id] = []) {
  const stores = state.me.stores;
  if (stores.length < 2) {
    root.innerHTML = `<h1>Stock transfers</h1><div class="card empty">Transfers move stock between your stores.
      Add a second store in Settings → Stores to use them.</div>`;
    return;
  }
  if (id) return detail(root, id);
  let status = '';
  root.innerHTML = `
    <div class="row between"><h1>Stock transfers ${helpLink('stock-transfers', 'How transfers work')}</h1>
      <div class="row"><select data-status aria-label="Status"><option value="">All transfers</option>
        ${Object.entries(STATUS).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join('')}</select>
        <a class="btn" href="#/inventory">Inventory</a><button class="btn primary" data-new>New transfer</button></div>
    </div>
    <div data-list><div class="empty">Loading…</div></div>`;
  const $ = (s) => root.querySelector(s);

  async function load() {
    try {
      const rows = await api(`/stock-transfers${status ? `?status=${status}` : ''}`);
      $('[data-list]').innerHTML = rows.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Transfer</th><th>From</th><th>To</th><th>Status</th><th class="num">Units</th><th class="num">Value</th><th>Created</th><th>Dispatched</th><th>Received</th></tr></thead>
        <tbody>${rows.map((t) => `<tr class="clickable" data-open="${t.id}">
          <td><b>${esc(t.transfer_no)}</b></td><td>${esc(t.from_store_name)}</td><td>${esc(t.to_store_name)}</td>
          <td><span class="badge ${STATUS[t.status][1]}">${STATUS[t.status][0]}</span></td>
          <td class="num">${t.units_received != null && t.units_received !== t.units_sent ? `${t.units_received} of ${t.units_sent}` : t.units_sent}</td>
          <td class="num">${money(t.value_cents)}</td>
          <td class="nowrap">${fmtDateTime(t.created_at)}</td><td class="nowrap">${fmtDateTime(t.dispatched_at)}</td>
          <td class="nowrap">${fmtDateTime(t.received_at)}</td></tr>`).join('')}</tbody></table></div>`
        : '<div class="card empty">No transfers yet. Move stock from a store with too much to one that is running low.</div>';
    } catch (err) {
      errorToast(err);
    }
  }

  $('[data-status]').addEventListener('change', (e) => { status = e.target.value; load(); });
  $('[data-new]').addEventListener('click', () => editor());
  $('[data-list]').addEventListener('click', (e) => {
    const r = e.target.closest('[data-open]');
    if (r) location.hash = `#/stock-transfers/${r.dataset.open}`;
  });
  await load();
}

/** Create or edit a draft. */
function editor(existing = null) {
  const stores = state.me.stores;
  let from = existing?.from_store_id || currentRegister()?.store_id || stores[0].id;
  let to = existing?.to_store_id || stores.find((s) => s.id !== from).id;
  let products = [];
  const lines = new Map((existing?.items || []).map((i) => [i.product_id, i.qty_sent]));
  const opts = (sel) => stores.map((s) => `<option value="${s.id}" ${s.id === sel ? 'selected' : ''}>${esc(s.name)}</option>`).join('');
  modal({
    title: existing ? `Edit ${existing.transfer_no}` : 'New stock transfer',
    wide: true,
    body: `<div class="row"><label class="field grow"><span>From</span><select data-from>${opts(from)}</select></label>
        <label class="field grow"><span>To</span><select data-to>${opts(to)}</select></label></div>
      <div class="row"><select data-pick class="grow" aria-label="Product to add"></select><button class="btn" data-add>Add</button></div>
      <div data-lines></div>
      <label class="field"><span>Note</span><input data-note maxlength="300" value="${esc(existing?.note || '')}" placeholder="e.g. Rebalancing before the weekend"></label>
      <p class="error" data-err></p>`,
    foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save draft</button>',
    onOpen: async (el, close) => {
      const $ = (s) => el.querySelector(s);
      const byId = () => new Map(products.map((p) => [p.id, p]));
      const drawLines = () => {
        const m = byId();
        $('[data-lines]').innerHTML = lines.size ? `<div class="table-wrap"><table><thead><tr><th>Product</th><th class="num">Available</th>
          <th class="num">Send</th><th></th></tr></thead><tbody>${[...lines].map(([pid, qty]) => {
            const p = m.get(pid);
            return `<tr><td>${esc(p ? label(p) : 'Product')}</td><td class="num ${p && p.qty < qty ? 'text-danger' : ''}">${p?.qty ?? 0}</td>
              <td class="num"><input type="number" min="1" step="1" class="qty" data-q="${pid}" value="${qty}" aria-label="Quantity"></td>
              <td><button class="btn sm ghost" data-rm="${pid}" aria-label="Remove">✕</button></td></tr>`;
          }).join('')}</tbody></table></div>` : '<div class="empty">Add the products to send.</div>';
      };
      const loadProducts = async () => {
        products = (await api(`/inventory?store_id=${from}`)).rows;
        $('[data-pick]').innerHTML = `<option value="">Choose a product…</option>${products.map((p) =>
          `<option value="${p.id}">${esc(label(p))} · ${p.qty} available</option>`).join('')}`;
        drawLines();
      };
      $('[data-from]').addEventListener('change', (e) => { from = e.target.value; loadProducts().catch(errorToast); });
      $('[data-to]').addEventListener('change', (e) => { to = e.target.value; });
      $('[data-add]').addEventListener('click', () => {
        const pid = $('[data-pick]').value;
        if (pid) { lines.set(pid, (lines.get(pid) || 0) + 1); drawLines(); }
      });
      $('[data-lines]').addEventListener('change', (e) => {
        const q = e.target.closest('[data-q]');
        if (q) lines.set(q.dataset.q, Number(q.value) || 1);
        drawLines();
      });
      $('[data-lines]').addEventListener('click', (e) => {
        const rm = e.target.closest('[data-rm]');
        if (rm) { lines.delete(rm.dataset.rm); drawLines(); }
      });
      $('[data-save]').addEventListener('click', async () => {
        const body = { from_store_id: from, to_store_id: to, note: $('[data-note]').value,
          lines: [...lines].map(([product_id, qty]) => ({ product_id, qty })) };
        try {
          const t = await api(existing ? `/stock-transfers/${existing.id}` : '/stock-transfers', { method: existing ? 'PUT' : 'POST', body });
          close();
          toast(`${t.transfer_no} saved as a draft`, 'ok');
          if (existing) location.reload();
          else location.hash = `#/stock-transfers/${t.id}`;
        } catch (err) {
          $('[data-err]').textContent = err.message;
        }
      });
      await loadProducts().catch(errorToast);
    },
  });
}

async function detail(root, id) {
  let t = null;
  const load = async () => {
    try {
      t = await api(`/stock-transfers/${id}`);
      draw();
    } catch (err) {
      errorToast(err);
    }
  };
  const act = async (path, body, msg) => {
    try {
      t = await api(`/stock-transfers/${id}/${path}`, { method: 'POST', body });
      toast(msg, 'ok');
      draw();
      return true;
    } catch (err) {
      errorToast(err);
      return false;
    }
  };

  function receive() {
    modal({
      title: `Receive ${t.transfer_no}`,
      wide: true,
      body: `<p>Count what arrived at ${esc(t.to_store_name)}. It is added to stock there and can be sold straight away.</p>
        <div class="table-wrap"><table><thead><tr><th>Product</th><th class="num">Sent</th><th class="num">Received</th></tr></thead>
        <tbody>${t.items.map((i) => `<tr><td>${esc(label(i))}</td><td class="num">${i.qty_sent}</td>
          <td class="num"><input type="number" class="qty" min="0" max="${i.qty_sent}" step="1" data-r="${i.product_id}" value="${i.qty_sent}" aria-label="Received"></td></tr>`).join('')}
        </tbody></table></div>
        <label class="field" data-notewrap hidden><span>What happened to the missing items?</span><input data-note maxlength="300"></label>
        <p class="error" data-err></p>`,
      foot: '<button class="btn" data-close>Back</button><button class="btn primary" data-go>Receive stock</button>',
      onOpen: (el, close) => {
        const short = () => [...el.querySelectorAll('[data-r]')].some((i) => Number(i.value) < Number(i.max));
        el.addEventListener('input', () => { el.querySelector('[data-notewrap]').hidden = !short(); });
        el.querySelector('[data-go]').addEventListener('click', async () => {
          try {
            t = await api(`/stock-transfers/${id}/receive`, { method: 'POST', body: {
              note: el.querySelector('[data-note]').value,
              lines: [...el.querySelectorAll('[data-r]')].map((i) => ({ product_id: i.dataset.r, qty_received: Number(i.value) })) } });
            close();
            toast(`${t.transfer_no} received`, 'ok');
            draw();
          } catch (err) {
            el.querySelector('[data-err]').textContent = err.message;
          }
        });
      },
    });
  }

  function draw() {
    const shortfall = t.status === 'received' && t.items.some((i) => i.qty_received < i.qty_sent);
    root.innerHTML = `
      <div class="row between"><div><a href="#/stock-transfers" class="muted small">← Stock transfers</a>
        <h1>${esc(t.transfer_no)} <span class="badge ${STATUS[t.status][1]}">${STATUS[t.status][0]}</span></h1>
        <p class="muted">${esc(t.from_store_name)} → ${esc(t.to_store_name)} · ${t.units_sent} units · ${money(t.value_cents)} at cost</p></div>
        <div class="row">
          ${t.status === 'draft' ? '<button class="btn" data-edit>Edit</button><button class="btn primary" data-dispatch>Dispatch</button>' : ''}
          ${t.status === 'in_transit' ? '<button class="btn primary" data-receive>Receive</button>' : ''}
          ${['draft', 'in_transit'].includes(t.status) ? '<button class="btn danger" data-cancel>Cancel transfer</button>' : ''}
        </div></div>
      ${t.status === 'in_transit' ? `<div class="card warn">This stock has left ${esc(t.from_store_name)} and cannot be sold anywhere until ${esc(t.to_store_name)} receives it.</div>` : ''}
      ${t.note ? `<p>${esc(t.note)}</p>` : ''}
      ${shortfall ? `<div class="card warn"><b>Shortfall on arrival.</b> ${esc(t.receive_note)}</div>` : ''}
      <div class="table-wrap"><table><thead><tr><th>Product</th><th>SKU</th><th class="num">Sent</th><th class="num">Received</th>
        <th class="num">Now at ${esc(t.from_store_name)}</th><th class="num">Now at ${esc(t.to_store_name)}</th></tr></thead>
        <tbody>${t.items.map((i) => `<tr><td><b>${esc(label(i))}</b></td><td>${esc(i.sku)}</td><td class="num">${i.qty_sent}</td>
          <td class="num ${i.qty_received != null && i.qty_received < i.qty_sent ? 'text-danger' : ''}">${i.qty_received ?? '—'}</td>
          <td class="num">${i.from_qty}</td><td class="num">${i.to_qty}</td></tr>`).join('')}</tbody></table></div>
      <p class="muted small">Created ${fmtDateTime(t.created_at)}${t.created_by_name ? ` by ${esc(t.created_by_name)}` : ''}
        ${t.dispatched_at ? ` · dispatched ${fmtDateTime(t.dispatched_at)} by ${esc(t.dispatched_by_name || '')}` : ''}
        ${t.received_at ? ` · received ${fmtDateTime(t.received_at)} by ${esc(t.received_by_name || '')}` : ''}</p>`;
    const on = (sel, fn) => root.querySelector(sel)?.addEventListener('click', fn);
    on('[data-edit]', () => editor(t));
    on('[data-dispatch]', async () => {
      if (await confirmDialog('Dispatch transfer', `Take ${t.units_sent} units out of ${t.from_store_name} now? They will be in transit until ${t.to_store_name} receives them.`, { confirmText: 'Dispatch' })) {
        act('dispatch', undefined, `${t.transfer_no} dispatched`);
      }
    });
    on('[data-receive]', receive);
    on('[data-cancel]', async () => {
      const msg = t.status === 'in_transit' ? `The stock goes back into ${t.from_store_name}.` : 'The draft is closed.';
      if (await confirmDialog('Cancel transfer', `Cancel ${t.transfer_no}? ${msg}`, { confirmText: 'Cancel transfer', danger: true })) {
        act('cancel', undefined, `${t.transfer_no} cancelled`);
      }
    });
  }

  root.innerHTML = '<div class="empty">Loading…</div>';
  await load();
}
