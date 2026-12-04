// US-604: suppliers, purchase orders and receiving deliveries.
import { api } from '../api.js';
import { state, currentRegister } from '../state.js';
import { esc, money, fromCents, toCents, modal, toast, errorToast, formValues, statusBadge, fmtDate, confirmDialog, localToday } from '../ui.js';

const STATUS = {
  draft: ['Draft', ''],
  sent: ['Sent', 'brand'],
  partially_received: ['Partly received', 'warn'],
  received: ['Received', 'ok'],
  closed: ['Closed', ''],
};
const TABS = [['open', 'Open'], ['draft', 'Drafts'], ['received', 'Received'], ['closed', 'Closed'], ['all', 'All'], ['suppliers', 'Suppliers']];

const label = (l) => `${l.name}${l.variant_name ? ` (${l.variant_name})` : ''}`;
const badge = (status) => statusBadge(...STATUS[status]);

export async function render(root, [initialTab] = []) {
  const stores = state.me.stores;
  const defaultStore = currentRegister()?.store_id || stores[0]?.id;
  let tab = TABS.some(([k]) => k === initialTab) ? initialTab : 'open';
  let suppliers = [];

  root.innerHTML = `
    <div class="row between"><h1>Purchasing</h1>
      <div class="row"><button class="btn" data-low>Order low stock</button><button class="btn primary" data-new>New order</button></div></div>
    <div class="chips" style="margin-bottom:1rem">${TABS.map(([k, l]) => `<button class="chip ${k === tab ? 'active' : ''}" data-tab="${k}">${l}</button>`).join('')}</div>
    <div data-body><div class="empty">Loading…</div></div>`;
  const $ = (s) => root.querySelector(s);

  async function show(name = tab) {
    tab = name;
    root.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    try {
      suppliers = await api('/purchasing/suppliers');
      if (tab === 'suppliers') drawSuppliers();
      else drawOrders(await api(`/purchasing/orders${tab === 'all' ? '' : `?status=${tab}`}`));
    } catch (err) {
      errorToast(err);
    }
  }

  // ---------------------------------------------------------------- orders list
  function drawOrders(orders) {
    $('[data-body]').innerHTML = orders.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Order</th><th>Supplier</th><th>Deliver to</th><th>Status</th><th>Expected</th>
        <th class="num">Received</th><th class="num">Total</th></tr></thead>
      <tbody>${orders.map((o) => {
        const late = o.expected_on && ['sent', 'partially_received'].includes(o.status) && o.expected_on.slice(0, 10) < localToday();
        return `<tr class="clickable" data-id="${o.id}">
          <td><b>${esc(o.po_number)}</b><div class="muted small">${fmtDate(o.created_at)}</div></td>
          <td>${esc(o.supplier_name)}</td><td>${esc(o.store_name)}</td><td>${badge(o.status)}</td>
          <td>${o.expected_on ? esc(o.expected_on.slice(0, 10)) : '<span class="muted">—</span>'}${late ? ` ${statusBadge('late', 'danger')}` : ''}</td>
          <td class="num">${o.qty_received} / ${o.qty_ordered}</td><td class="num"><b>${money(o.total_cents)}</b></td></tr>`;
      }).join('')}</tbody></table></div>`
      : `<div class="card empty">${tab === 'open' ? 'No orders waiting for delivery.' : 'No orders here yet.'}
          ${suppliers.length ? '' : '<p>Start by adding a supplier in the Suppliers tab.</p>'}</div>`;
  }

  // ---------------------------------------------------------------- suppliers
  function drawSuppliers() {
    $('[data-body]').innerHTML = `
      <div class="row end" style="margin-bottom:.75rem"><button class="btn" data-add-supplier>Add supplier</button></div>
      ${suppliers.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Supplier</th><th>Contact</th><th>Email</th><th>Phone</th><th class="num">Orders</th><th></th></tr></thead>
        <tbody>${suppliers.map((s) => `<tr class="clickable" data-supplier="${s.id}">
          <td><b>${esc(s.name)}</b></td><td>${esc(s.contact_name)}</td><td>${esc(s.email)}</td><td>${esc(s.phone)}</td>
          <td class="num">${s.orders}</td><td>${s.active ? '' : statusBadge('inactive', 'warn')}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="card empty">No suppliers yet.</div>'}`;
  }

  function supplierEditor(s = null) {
    return modal({
      title: s ? 'Edit supplier' : 'Add supplier',
      body: `<form class="stack" data-f>
        <label class="field"><span>Name</span><input type="text" name="name" required value="${esc(s?.name)}"></label>
        <div class="form-grid">
          <label class="field"><span>Contact person</span><input type="text" name="contact_name" value="${esc(s?.contact_name)}"></label>
          <label class="field"><span>Phone</span><input type="text" name="phone" value="${esc(s?.phone)}"></label>
        </div>
        <label class="field"><span>Email <span class="muted">(orders are emailed here when sent)</span></span>
          <input type="email" name="email" value="${esc(s?.email)}"></label>
        <label class="field"><span>Notes</span><input type="text" name="notes" value="${esc(s?.notes)}"></label>
        ${s ? `<label class="checkbox"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> Active</label>` : ''}
        <p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>',
      onOpen: (el, close) => el.querySelector('[data-save]').addEventListener('click', async () => {
        const f = el.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          const saved = s ? await api(`/purchasing/suppliers/${s.id}`, { method: 'PUT', body: formValues(f) })
            : await api('/purchasing/suppliers', { method: 'POST', body: formValues(f) });
          close(saved);
          toast('Supplier saved', 'ok');
        } catch (err) {
          el.querySelector('[data-err]').textContent = err.message;
        }
      }),
    }).done;
  }

  // ---------------------------------------------------------------- order editor
  async function editor(po = null, prefill = null) {
    if (!suppliers.some((s) => s.active)) {
      toast('Add a supplier first', 'error');
      const added = await supplierEditor();
      if (!added) return;
      suppliers = await api('/purchasing/suppliers');
    }
    let storeId = po?.store_id || prefill?.store_id || defaultStore;
    let catalog = await api(`/products?store_id=${storeId}`);
    const parents = new Set(catalog.filter((p) => p.parent_id).map((p) => p.parent_id));
    const orderable = () => catalog.filter((p) => p.track_stock && !parents.has(p.id));
    let lines = po ? po.lines.map((l) => ({ product_id: l.product_id, qty: l.qty_ordered, unit_cost: fromCents(l.unit_cost_cents) }))
      : prefill?.lines || [];

    modal({
      title: po ? `Edit ${po.po_number}` : 'New purchase order',
      wide: true,
      body: `<form class="stack" data-f>
        <div class="form-grid">
          <label class="field"><span>Supplier</span><select name="supplier_id" required>
            ${suppliers.filter((s) => s.active || s.id === po?.supplier_id).map((s) => `<option value="${s.id}" ${s.id === po?.supplier_id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
          </select></label>
          <label class="field"><span>Deliver to</span><select name="store_id">
            ${stores.map((s) => `<option value="${s.id}" ${s.id === storeId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
          <label class="field"><span>Expected on</span><input type="date" name="expected_on" value="${esc(po?.expected_on?.slice(0, 10) || '')}"></label>
        </div>
        <div data-lines></div>
        <div class="row">
          <select data-pick class="grow" aria-label="Product to add"></select>
          <button type="button" class="btn" data-add>Add product</button>
        </div>
        <label class="field"><span>Note to supplier</span><input type="text" name="note" maxlength="500" value="${esc(po?.note)}"></label>
        <p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn" data-save>Save draft</button><button class="btn primary" data-send>Save and send</button>',
      onOpen: (el, close) => {
        const f = el.querySelector('[data-f]');
        const byId = () => new Map(catalog.map((p) => [p.id, p]));

        function drawLines() {
          const map = byId();
          const total = lines.reduce((s, l) => s + (Number(l.qty) || 0) * (toCents(l.unit_cost || 0) || 0), 0);
          el.querySelector('[data-lines]').innerHTML = lines.length ? `<div class="table-wrap"><table>
            <thead><tr><th>Product</th><th class="num">On hand</th><th class="num">Reorder at</th><th>Quantity</th><th>Unit cost</th><th class="num">Line total</th><th></th></tr></thead>
            <tbody>${lines.map((l, i) => {
              const p = map.get(l.product_id);
              return `<tr><td>${p ? `${esc(label(p))} <span class="muted small">${esc(p.sku)}</span>` : '<span class="muted">Unavailable product</span>'}</td>
                <td class="num">${p?.stock_qty ?? '—'}</td><td class="num muted">${p?.reorder_point ?? '—'}</td>
                <td><input type="number" min="1" step="1" required data-qty="${i}" value="${esc(l.qty)}" style="width:6rem"></td>
                <td><input type="text" inputmode="decimal" required data-cost="${i}" value="${esc(l.unit_cost)}" style="width:7rem"></td>
                <td class="num">${money((Number(l.qty) || 0) * (toCents(l.unit_cost || 0) || 0))}</td>
                <td><button type="button" class="btn sm ghost" data-remove="${i}" aria-label="Remove">✕</button></td></tr>`;
            }).join('')}</tbody>
            <tfoot><tr><td colspan="5" class="num"><b>Total</b></td><td class="num"><b>${money(total)}</b></td><td></td></tr></tfoot></table></div>`
            : '<div class="card empty">No products yet. Add products that track stock below.</div>';
          const inOrder = new Set(lines.map((l) => l.product_id));
          el.querySelector('[data-pick]').innerHTML = `<option value="">Choose a product…</option>${orderable()
            .filter((p) => !inOrder.has(p.id)).map((p) => `<option value="${p.id}">${esc(label(p))} · ${esc(p.sku)} · on hand ${p.stock_qty}</option>`).join('')}`;
        }

        el.querySelector('[data-lines]').addEventListener('input', (e) => {
          const qi = e.target.dataset.qty;
          const ci = e.target.dataset.cost;
          if (qi !== undefined) lines[qi].qty = e.target.value;
          if (ci !== undefined) lines[ci].unit_cost = e.target.value;
        });
        el.querySelector('[data-lines]').addEventListener('change', () => {
          const focused = document.activeElement?.dataset;
          drawLines();
          const again = focused && el.querySelector(focused.qty !== undefined ? `[data-qty="${focused.qty}"]` : `[data-cost="${focused.cost}"]`);
          again?.focus();
        });
        el.querySelector('[data-lines]').addEventListener('click', (e) => {
          const r = e.target.closest('[data-remove]');
          if (r) { lines.splice(Number(r.dataset.remove), 1); drawLines(); }
        });
        el.querySelector('[data-add]').addEventListener('click', () => {
          const p = byId().get(el.querySelector('[data-pick]').value);
          if (!p) return;
          lines.push({ product_id: p.id, qty: p.reorder_qty || 1, unit_cost: fromCents(p.cost_cents) });
          drawLines();
        });
        f.store_id.addEventListener('change', async () => {
          storeId = f.store_id.value;
          catalog = await api(`/products?store_id=${storeId}`);
          drawLines();
        });

        async function save(send) {
          if (!f.reportValidity()) return;
          const v = formValues(f);
          const body = { supplier_id: v.supplier_id, store_id: v.store_id, expected_on: v.expected_on, note: v.note,
            lines: lines.map((l) => ({ product_id: l.product_id, qty: l.qty, unit_cost: l.unit_cost })) };
          try {
            let saved = po ? await api(`/purchasing/orders/${po.id}`, { method: 'PUT', body })
              : await api('/purchasing/orders', { method: 'POST', body });
            if (send) saved = await api(`/purchasing/orders/${saved.id}/send`, { method: 'POST' });
            close();
            toast(send ? `${saved.po_number} sent${saved.supplier_email ? ` to ${saved.supplier_email}` : ''}` : `${saved.po_number} saved as a draft`, 'ok');
            show(send ? 'open' : 'draft');
          } catch (err) {
            el.querySelector('[data-err]').textContent = err.message;
          }
        }
        el.querySelector('[data-save]').addEventListener('click', () => save(false));
        el.querySelector('[data-send]').addEventListener('click', () => save(true));
        drawLines();
      },
    });
  }

  // Draft an order for everything at or below its reorder point.
  async function orderLowStock() {
    const inv = await api(`/inventory?store_id=${defaultStore}&low=1`);
    if (!inv.rows.length) return toast('Nothing is at or below its reorder point', '');
    const lines = inv.rows.map((r) => ({
      product_id: r.id,
      qty: r.reorder_qty || Math.max(1, (r.reorder_point || 0) * 2 - r.qty),
      unit_cost: fromCents(r.cost_cents),
    }));
    editor(null, { store_id: defaultStore, lines });
  }

  // ---------------------------------------------------------------- order detail
  async function detail(id) {
    const po = await api(`/purchasing/orders/${id}`);
    const open = ['sent', 'partially_received'].includes(po.status);
    modal({
      title: `${po.po_number} · ${po.supplier_name}`,
      wide: true,
      body: `<div class="stack">
        <div class="row">${badge(po.status)} <span class="muted small">Deliver to ${esc(po.store_name)}
          ${po.expected_on ? ` · expected ${esc(po.expected_on.slice(0, 10))}` : ''} · created by ${esc(po.created_by_name || '')} ${fmtDate(po.created_at)}
          ${po.sent_at ? ` · sent ${fmtDate(po.sent_at)}` : ''}${po.received_at ? ` · received ${fmtDate(po.received_at)}` : ''}</span></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Product</th><th class="num">Ordered</th><th class="num">Received</th><th class="num">Due</th>
            <th class="num">Unit cost</th><th class="num">Line total</th><th class="num">On hand</th></tr></thead>
          <tbody>${po.lines.map((l) => `<tr><td>${esc(label(l))} <span class="muted small">${esc(l.sku)}</span></td>
            <td class="num">${l.qty_ordered}</td><td class="num">${l.qty_received}</td>
            <td class="num">${l.qty_ordered - l.qty_received || '<span class="muted">0</span>'}</td>
            <td class="num">${money(l.unit_cost_cents)}</td><td class="num">${money(l.qty_ordered * l.unit_cost_cents)}</td>
            <td class="num">${l.on_hand}</td></tr>`).join('')}</tbody>
          <tfoot><tr><td colspan="5" class="num"><b>Total</b></td><td class="num"><b>${money(po.total_cents)}</b></td><td></td></tr></tfoot>
        </table></div>
        ${po.note ? `<p class="muted small">Note: ${esc(po.note)}</p>` : ''}
        ${po.status === 'draft' ? '<p class="muted small">Sending marks the order as ordered and emails it to the supplier if they have an email address.</p>' : ''}
      </div>`,
      foot: `${po.status === 'draft' ? '<button class="btn danger" data-delete>Delete</button><button class="btn" data-edit>Edit</button><button class="btn primary" data-send>Send to supplier</button>' : ''}
        ${open ? '<button class="btn" data-close-po>Close order</button><button class="btn primary" data-receive>Receive delivery</button>' : ''}
        ${['received', 'closed'].includes(po.status) ? '<button class="btn primary" data-close>Done</button>' : ''}`,
      onOpen: (el, close) => {
        const on = (sel, fn) => el.querySelector(sel)?.addEventListener('click', async () => {
          try { await fn(); } catch (err) { errorToast(err); }
        });
        on('[data-edit]', () => { close(); editor(po); });
        on('[data-send]', async () => {
          const sent = await api(`/purchasing/orders/${po.id}/send`, { method: 'POST' });
          close();
          toast(`${po.po_number} sent${sent.supplier_email ? ` to ${sent.supplier_email}` : ''}`, 'ok');
          show('open');
        });
        on('[data-delete]', async () => {
          if (!(await confirmDialog('Delete draft?', `${po.po_number} will be removed.`, { confirmText: 'Delete', danger: true }))) return;
          await api(`/purchasing/orders/${po.id}`, { method: 'DELETE' });
          close();
          toast('Draft deleted', 'ok');
          show();
        });
        on('[data-close-po]', async () => {
          const due = po.lines.reduce((s, l) => s + l.qty_ordered - l.qty_received, 0);
          if (!(await confirmDialog('Close this order?', `${due} item(s) are still due. Closing means you no longer expect them.`, { confirmText: 'Close order' }))) return;
          await api(`/purchasing/orders/${po.id}/close`, { method: 'POST', body: { reason: 'Remaining items not expected' } });
          close();
          toast(`${po.po_number} closed`, 'ok');
          show();
        });
        on('[data-receive]', () => { close(); receive(po); });
      },
    });
  }

  function receive(po) {
    const due = po.lines.filter((l) => l.qty_ordered > l.qty_received);
    modal({
      title: `Receive delivery: ${po.po_number}`,
      wide: true,
      body: `<form class="stack" data-f>
        <p class="muted small">Enter what actually arrived at ${esc(po.store_name)}. Change the unit cost if the supplier's invoice differs;
          product costs are updated to the average of stock on hand and stock received.</p>
        <div class="table-wrap"><table>
          <thead><tr><th>Product</th><th class="num">Due</th><th>Received now</th><th>Unit cost</th></tr></thead>
          <tbody>${due.map((l) => `<tr><td>${esc(label(l))} <span class="muted small">${esc(l.sku)}</span></td>
            <td class="num">${l.qty_ordered - l.qty_received}</td>
            <td><input type="number" min="0" max="${l.qty_ordered - l.qty_received}" step="1" data-line="${l.id}" value="${l.qty_ordered - l.qty_received}" style="width:6rem"></td>
            <td><input type="text" inputmode="decimal" data-cost="${l.id}" value="${fromCents(l.unit_cost_cents)}" style="width:7rem"></td></tr>`).join('')}
          </tbody></table></div>
        <label class="field"><span>Delivery note or invoice number</span><input type="text" name="note" maxlength="200"></label>
        <p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-go>Add to stock</button>',
      onOpen: (el, close) => el.querySelector('[data-go]').addEventListener('click', async (e) => {
        const f = el.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        const lines = [...f.querySelectorAll('[data-line]')].map((i) => ({
          line_id: i.dataset.line, qty: Number(i.value) || 0, unit_cost: f.querySelector(`[data-cost="${i.dataset.line}"]`).value,
        })).filter((l) => l.qty > 0);
        if (!lines.length) { el.querySelector('[data-err]').textContent = 'Enter at least one quantity'; return; }
        e.target.disabled = true;
        try {
          const r = await api(`/purchasing/orders/${po.id}/receive`, { method: 'POST', body: { lines, note: f.note.value } });
          close();
          toast(r.status === 'received' ? `${po.po_number} fully received` : `${po.po_number} partly received`, 'ok');
          show(r.status === 'received' ? 'received' : 'open');
        } catch (err) {
          el.querySelector('[data-err]').textContent = err.message;
          e.target.disabled = false;
        }
      }),
    });
  }

  // ---------------------------------------------------------------- events
  root.querySelector('.chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) show(b.dataset.tab);
  });
  $('[data-new]').addEventListener('click', () => editor().catch(errorToast));
  $('[data-low]').addEventListener('click', () => orderLowStock().catch(errorToast));
  $('[data-body]').addEventListener('click', async (e) => {
    const row = e.target.closest('[data-id]');
    const sup = e.target.closest('[data-supplier]');
    try {
      if (row) await detail(row.dataset.id);
      if (sup) { if (await supplierEditor(suppliers.find((s) => s.id === sup.dataset.supplier))) show('suppliers'); }
      if (e.target.closest('[data-add-supplier]')) { if (await supplierEditor()) show('suppliers'); }
    } catch (err) {
      errorToast(err);
    }
  });
  await show();
}
