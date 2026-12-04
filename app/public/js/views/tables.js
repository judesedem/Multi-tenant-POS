// US-409: table service. The floor plan, each table's order by course,
// sending courses to the kitchen, and taking the bill to the till.
import { api } from '../api.js';
import { go, loadMe } from '../app.js';
import { pickModifiers } from '../modifierPicker.js';
import { state, can, currentRegister, tenantKey, storeName } from '../state.js';
import { esc, money, modal, toast, errorToast, formValues, confirmDialog, statusBadge } from '../ui.js';

let timer = null;
export function destroy() {
  clearInterval(timer);
  timer = null;
}

const STATUS = { held: ['not sent', 'warn'], fired: ['in kitchen', 'brand'], ready: ['ready', 'ok'], served: ['served', ''], void: ['void', 'danger'] };
const minutesSince = (t) => Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 60000));
const ago = (t) => { const m = minutesSince(t); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };

/** The store this device serves: its register's store, else the first store with tables. */
export function serviceStore() {
  const reg = currentRegister();
  const withTables = state.me.stores.filter((s) => s.has_tables);
  return (reg && state.me.stores.find((s) => s.id === reg.store_id && s.has_tables)) || withTables[0] || state.me.stores[0];
}

export async function render(root, [orderId] = []) {
  destroy();
  if (orderId) return orderView(root, orderId);
  return floor(root);
}

// ---------------------------------------------------------------- floor plan
async function floor(root) {
  const store = serviceStore();
  root.innerHTML = `
    <div class="row between"><h1>Tables <span class="muted small">${esc(store.name)}</span></h1>
      <div class="row"><a class="btn" href="#/kitchen">Kitchen display</a>
        ${can('settings.manage') ? '<button class="btn" data-setup>Set up tables</button>' : ''}</div></div>
    <div data-floor><div class="empty">Loading…</div></div>`;
  const draw = async () => {
    const tables = await api(`/tables?store_id=${store.id}`);
    const areas = [...new Set(tables.map((t) => t.area || 'Tables'))];
    root.querySelector('[data-floor]').innerHTML = tables.length ? areas.map((a) => `
      <h2 class="small muted" style="margin:1rem 0 .5rem">${esc(a)}</h2>
      <div class="table-grid">${tables.filter((t) => (t.area || 'Tables') === a).map((t) => `
        <button class="table-tile ${t.order_id ? 'busy' : ''} ${t.ready ? 'ready' : ''}" data-t="${t.id}" data-o="${t.order_id || ''}">
          <b>${esc(t.name)}</b>
          ${t.order_id ? `<span class="small">${t.guests} guest${t.guests === 1 ? '' : 's'} · ${ago(t.opened_at)}</span>
            <span class="small">${t.items} item${t.items === 1 ? '' : 's'}${t.held ? ` · ${t.held} not sent` : ''}</span>
            ${t.ready ? '<span class="badge ok">food ready</span>' : ''}`
            : `<span class="small muted">Free · ${t.seats} seats</span>`}
        </button>`).join('')}</div>`).join('')
      : `<div class="card empty">No tables in ${esc(store.name)} yet.${can('settings.manage') ? ' Use "Set up tables" to add them.' : ''}</div>`;
  };
  root.querySelector('[data-floor]').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-t]');
    if (!b) return;
    if (b.dataset.o) return go(`tables/${b.dataset.o}`);
    modal({
      title: `Seat ${b.querySelector('b').textContent}`,
      body: `<form class="stack" data-f>
        <label class="field"><span>Guests</span><input type="number" name="guests" min="1" max="100" value="2" required></label>
        <label class="field"><span>Note (optional)</span><input name="note" maxlength="200" placeholder="e.g. birthday, high chair"></label></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Open table</button>',
      onOpen: (el, close) => {
        const open = async () => {
          try {
            const o = await api(`/tables/${b.dataset.t}/open`, { method: 'POST', body: formValues(el.querySelector('[data-f]')) });
            close();
            go(`tables/${o.id}`);
          } catch (err) { errorToast(err); }
        };
        el.querySelector('[data-ok]').addEventListener('click', open);
        el.querySelector('[data-f]').addEventListener('submit', (ev) => { ev.preventDefault(); open(); });
      },
    });
  });
  root.querySelector('[data-setup]')?.addEventListener('click', () => setupTables(store, draw));
  await draw();
  timer = setInterval(() => draw().catch(() => {}), 15000);
}

function setupTables(store, after) {
  modal({
    title: `Tables in ${store.name}`,
    wide: true,
    body: `<div data-list class="stack"></div>
      <form class="row" data-add style="margin-top:1rem;align-items:flex-end">
        <label class="field"><span>Name</span><input name="name" required maxlength="40" placeholder="T7" style="width:7rem"></label>
        <label class="field"><span>Area</span><input name="area" maxlength="40" placeholder="Inside" style="width:9rem"></label>
        <label class="field"><span>Seats</span><input name="seats" type="number" min="1" max="100" value="4" style="width:5rem"></label>
        <button class="btn primary">Add table</button></form>`,
    foot: '<button class="btn primary" data-close>Done</button>',
    onOpen: (el) => {
      const draw = async () => {
        const tables = await api(`/tables?store_id=${store.id}`);
        el.querySelector('[data-list]').innerHTML = tables.length ? `<table><tbody>${tables.map((t) => `<tr>
          <td><b>${esc(t.name)}</b></td><td>${esc(t.area)}</td><td>${t.seats} seats</td>
          <td class="num"><button class="btn sm ghost" data-rm="${t.id}" ${t.order_id ? 'disabled title="Has an open order"' : ''}>Remove</button></td></tr>`).join('')}</tbody></table>`
          : '<div class="muted">No tables yet.</div>';
      };
      el.querySelector('[data-add]').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('/tables', { method: 'POST', body: { ...formValues(e.target), store_id: store.id } });
          e.target.name.value = '';
          await draw();
          await loadMe();
          after().catch(() => {});
        } catch (err) { errorToast(err); }
      });
      el.querySelector('[data-list]').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-rm]');
        if (!b) return;
        try {
          await api(`/tables/${b.dataset.rm}`, { method: 'DELETE' });
          await draw();
          await loadMe();
          after().catch(() => {});
        } catch (err) { errorToast(err); }
      });
      draw().catch(errorToast);
    },
  });
}

// ---------------------------------------------------------------- one table's order
async function orderView(root, orderId) {
  let order = await api(`/tables/orders/${orderId}`);
  if (order.status !== 'open') {
    toast(`That order is ${order.status}`);
    return go('tables');
  }
  const products = await api(`/products?store_id=${order.store_id}&till=1`);
  const byId = new Map(products.map((p) => [p.id, p]));
  const categories = [...new Map(products.filter((p) => p.category_id).map((p) => [p.category_id, p.category_name])).entries()];
  let course = 1;
  let cat = null;
  let q = '';

  root.innerHTML = `
    <p><a href="#/tables">← Tables</a></p>
    <div class="row between"><div><h1 data-title></h1><div class="muted small" data-sub></div></div>
      <div class="row"><button class="btn" data-move>Move table</button><button class="btn danger" data-cancel>Cancel order</button></div></div>
    <div class="order-layout">
      <section>
        <div class="row" style="margin-bottom:.5rem">
          <input type="search" data-q placeholder="Search menu" class="grow" aria-label="Search menu">
          <span class="small muted">Add to</span>
          <div class="row" data-courses></div></div>
        <div class="chips" data-chips></div>
        <div class="tiles" data-tiles></div>
      </section>
      <aside class="card stack order-ticket">
        <div data-items></div>
        <div class="row between"><b>Running total</b><b data-total></b></div>
        <div class="stack" data-actions></div>
      </aside>
    </div>`;
  const $ = (s) => root.querySelector(s);

  function drawHead() {
    $('[data-title]').textContent = order.table_name;
    $('[data-sub]').textContent = `${order.guests} guest${order.guests === 1 ? '' : 's'} · open ${ago(order.opened_at)}${order.note ? ` · ${order.note}` : ''}`;
    $('[data-courses]').innerHTML = [1, 2, 3, 4].map((n) => `<button class="btn sm ${n === course ? 'active' : ''}" data-course="${n}">Course ${n}</button>`).join('');
  }
  function drawMenu() {
    $('[data-chips]').innerHTML = [`<button class="chip ${cat ? '' : 'active'}" data-cat="">All</button>`,
      ...categories.map(([id, name]) => `<button class="chip ${cat === id ? 'active' : ''}" data-cat="${id}">${esc(name)}</button>`)].join('');
    const list = products.filter((p) => (!cat || p.category_id === cat)
      && (!q || `${p.name} ${p.variant_name || ''}`.toLowerCase().includes(q)));
    $('[data-tiles]').innerHTML = list.map((p) => `<button class="tile" data-pid="${p.id}" style="--tile:${esc(p.category_color || '#0b6e4f')}">
      <span><b>${esc(p.name)}</b>${p.variant_name ? `<div class="variant">${esc(p.variant_name)}</div>` : ''}</span>
      <span class="price">${money(p.price_cents)}</span></button>`).join('') || '<div class="empty">Nothing matches.</div>';
  }
  function drawOrder() {
    const courses = [...new Set(order.items.map((i) => i.course))].sort();
    $('[data-items]').innerHTML = order.items.length ? courses.map((n) => {
      const items = order.items.filter((i) => i.course === n);
      const held = items.filter((i) => i.status === 'held').length;
      return `<div class="course"><div class="row between"><b>Course ${n}</b>
          ${held ? `<button class="btn sm primary" data-fire="${n}">Send course ${n}</button>` : ''}</div>
        ${items.map((i) => `<button class="order-item ${i.status}" data-item="${i.id}">
          <span><b>${i.qty} × ${esc(i.name)}</b>
            ${i.modifiers.length ? `<span class="muted small"> ${i.modifiers.map((m) => esc(m.name)).join(', ')}</span>` : ''}
            ${i.note ? `<div class="small"><i>${esc(i.note)}</i></div>` : ''}
            ${i.status === 'void' ? `<div class="small text-danger">Void: ${esc(i.void_reason)}</div>` : ''}</span>
          ${statusBadge(STATUS[i.status][0] + (i.status === 'fired' && i.ticket_number ? ` #${i.ticket_number}` : ''), STATUS[i.status][1])}
        </button>`).join('')}</div>`;
    }).join('') : '<div class="empty">Tap menu items to add them.</div>';
    $('[data-total]').textContent = money(order.estimate_cents);
    const held = order.items.filter((i) => i.status === 'held').length;
    const ready = order.items.filter((i) => i.status === 'ready').length;
    const billable = order.items.filter((i) => i.status !== 'void').length;
    $('[data-actions]').innerHTML = `
      ${held ? `<button class="btn primary lg block" data-fire-all>Send ${held} item${held === 1 ? '' : 's'} to kitchen</button>` : ''}
      ${ready ? `<button class="btn block" data-served>Mark ${ready} ready item${ready === 1 ? '' : 's'} as served</button>` : ''}
      <button class="btn lg block" data-bill ${billable ? '' : 'disabled'}>Bill · take payment</button>
      <p class="muted small">Items wait here until you send them, so you can hold mains until starters are finished.</p>`;
  }
  const drawAll = () => { drawHead(); drawMenu(); drawOrder(); };
  const refresh = async () => { order = await api(`/tables/orders/${orderId}`); if (order.status !== 'open') return go('tables'); drawHead(); drawOrder(); };

  async function addItem(p) {
    let modifierIds = [];
    let note = '';
    const noteField = '<label class="field"><span>Note for the kitchen (optional)</span><input data-note maxlength="200" placeholder="e.g. no onions"></label>';
    if (p.modifier_groups?.length) {
      const r = await pickModifiers(p, { extra: noteField });
      if (!r) return;
      modifierIds = r.ids;
      note = r.el.querySelector('[data-note]').value.trim();
    }
    try {
      order = await api(`/tables/orders/${orderId}/items`, { method: 'POST',
        body: { items: [{ product_id: p.id, qty: 1, modifier_ids: modifierIds, note, course }] } });
      drawOrder();
    } catch (err) { errorToast(err); }
  }

  $('[data-tiles]').addEventListener('click', (e) => {
    const t = e.target.closest('[data-pid]');
    if (t) addItem(byId.get(t.dataset.pid));
  });
  $('[data-chips]').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat]');
    if (b) { cat = b.dataset.cat || null; drawMenu(); }
  });
  $('[data-q]').addEventListener('input', (e) => { q = e.target.value.trim().toLowerCase(); drawMenu(); });
  $('[data-courses]').addEventListener('click', (e) => {
    const b = e.target.closest('[data-course]');
    if (b) { course = Number(b.dataset.course); drawHead(); }
  });

  const fire = async (c) => {
    try {
      const r = await api(`/tables/orders/${orderId}/fire`, { method: 'POST', body: c ? { course: c } : {} });
      order = r;
      drawOrder();
      toast(`Sent to the kitchen: ticket${r.tickets.length > 1 ? 's' : ''} ${r.tickets.map((t) => `#${t.number}`).join(', ')}`, 'ok');
    } catch (err) { errorToast(err); }
  };
  root.querySelector('.order-ticket').addEventListener('click', async (e) => {
    const f = e.target.closest('[data-fire]');
    if (f) return fire(Number(f.dataset.fire));
    if (e.target.closest('[data-fire-all]')) return fire(null);
    if (e.target.closest('[data-served]')) {
      try { order = await api(`/tables/orders/${orderId}/served`, { method: 'POST' }); drawOrder(); } catch (err) { errorToast(err); }
      return;
    }
    if (e.target.closest('[data-bill]')) return bill();
    const it = e.target.closest('[data-item]');
    if (it) editItem(order.items.find((i) => i.id === it.dataset.item));
  });

  function editItem(i) {
    if (i.status === 'void') return;
    const held = i.status === 'held';
    modal({
      title: `${i.qty} × ${i.name}`,
      body: held ? `<form class="stack" data-f>
          <div class="form-grid">
            <label class="field"><span>Quantity</span><input type="number" name="qty" min="1" max="1000" value="${i.qty}"></label>
            <label class="field"><span>Course</span><input type="number" name="course" min="1" max="9" value="${i.course}"></label></div>
          <label class="field"><span>Note for the kitchen</span><input name="note" maxlength="200" value="${esc(i.note)}"></label></form>`
        : `<form class="stack" data-f><p>This item has gone to the kitchen. Removing it voids it, and the kitchen and the audit log see why.</p>
          <label class="field"><span>Reason</span><input name="reason" required maxlength="200" placeholder="e.g. customer changed their mind"></label></form>`,
      foot: held ? '<button class="btn danger" data-rm>Remove</button><span class="grow"></span><button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>'
        : '<button class="btn" data-close>Keep</button><button class="btn danger" data-rm>Void item</button>',
      onOpen: (el, close) => {
        const f = el.querySelector('[data-f]');
        const send = async (body) => {
          try {
            order = await api(`/tables/orders/${orderId}/items/${i.id}`, { method: 'PUT', body });
            close();
            drawOrder();
          } catch (err) { errorToast(err); }
        };
        el.querySelector('[data-save]')?.addEventListener('click', () => send(formValues(f)));
        el.querySelector('[data-rm]').addEventListener('click', () => {
          if (!held && !f.reportValidity()) return;
          send({ remove: true, reason: f.reason?.value });
        });
      },
    });
  }

  // Hand the bill to the till: the order's items become the basket.
  async function bill() {
    const reg = currentRegister();
    if (!reg) { toast('Choose this device\'s register on the Sell screen first', 'error'); return go('pos'); }
    if (reg.store_id !== order.store_id) return toast(`This device is a register in ${storeName(reg.store_id)}; take the bill on a register in this store`, 'error');
    const key = tenantKey(`basket.${reg.id}`);
    const current = JSON.parse(localStorage.getItem(key) || 'null');
    if (current?.lines?.length && current.table?.order_id !== orderId
      && !(await confirmDialog('Replace the basket?', 'The till has items in its basket. Hold them first if you need them.'))) return;
    const lines = order.items.filter((i) => i.status !== 'void').map((i) => ({
      product_id: i.product_id, qty: i.qty, discount_pct: 0, modifier_ids: i.modifier_ids }));
    localStorage.setItem(key, JSON.stringify({ lines, basket_discount_pct: 0, customer_email: '', customer: null, redeem_points: 0,
      table: { order_id: orderId, name: order.table_name } }));
    go('pos');
  }

  $('[data-move]').addEventListener('click', async () => {
    const tables = (await api(`/tables?store_id=${order.store_id}`)).filter((t) => !t.order_id);
    if (!tables.length) return toast('Every table is taken');
    modal({
      title: `Move ${order.table_name} to…`,
      body: `<div class="table-grid">${tables.map((t) => `<button class="table-tile" data-to="${t.id}"><b>${esc(t.name)}</b><span class="small muted">${esc(t.area)} · ${t.seats} seats</span></button>`).join('')}</div>`,
      onOpen: (el, close) => el.querySelectorAll('[data-to]').forEach((b) => b.addEventListener('click', async () => {
        try {
          order = await api(`/tables/orders/${orderId}/move`, { method: 'POST', body: { table_id: b.dataset.to } });
          close();
          drawHead();
          toast(`Moved to ${order.table_name}`, 'ok');
        } catch (err) { errorToast(err); }
      })),
    });
  });
  $('[data-cancel]').addEventListener('click', async () => {
    const sent = order.items.some((i) => ['fired', 'ready', 'served'].includes(i.status));
    let reason = '';
    if (sent) {
      reason = prompt('Some items have gone to the kitchen. Why is this order being cancelled?', '');
      if (!reason) return;
    } else if (!(await confirmDialog(`Cancel ${order.table_name}'s order?`, 'The table becomes free.', { confirmText: 'Cancel order', danger: true }))) return;
    try {
      await api(`/tables/orders/${orderId}/cancel`, { method: 'POST', body: { reason } });
      toast('Order cancelled');
      go('tables');
    } catch (err) { errorToast(err); }
  });

  drawAll();
  timer = setInterval(() => refresh().catch(() => {}), 15000);
}
