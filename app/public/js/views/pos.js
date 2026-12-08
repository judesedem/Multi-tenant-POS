// The till (EP-04, EP-05, EP-09): scan / tap / search, basket, discounts,
// hold & recall, void, split tenders, receipts, and offline selling.
import { hardware } from '../hardware.js';
import { computeBasket, settlePayments, rewardBase, maxRedeemablePoints, pointsEarned, resolvePrice, applyModifiers } from '/shared/calc.js';
import { api, newKey, enqueueSale, recordRemoval, download } from '../api.js';
import { queueAfterOnlineFailure } from '/shared/outbox.js';
import { getSnapshot, setSnapshot } from '../localStore.js';
import { pickModifiers } from '../modifierPicker.js';
import { state, can, currentRegister, setRegister, tenantKey, storeName } from '../state.js';
import {
  esc, money, toCents, fromCents, modal, toast, errorToast, withApproval, receiptHtml, printReceipt, receiptSendButtons, wireReceiptSend,
  methodName, confirmDialog,
} from '../ui.js';

// F3: how long a checkout waits for the server before keeping the sale on the device.
const SALE_TIMEOUT_MS = 8000;

let cleanup = [];

export function destroy() {
  cleanup.forEach((fn) => fn());
  cleanup = [];
}

export async function render(root) {
  let register = currentRegister();
  const pending = localStorage.getItem('pos.pending-register');
  if (!register && pending && state.me.registers.some((r) => r.id === pending)) {
    setRegister(pending);
    register = currentRegister();
  }
  localStorage.removeItem('pos.pending-register');
  if (!register && state.me.registers.length === 1) {
    setRegister(state.me.registers[0].id);
    register = currentRegister();
  }
  if (!register) return chooseRegister(root);

  // ---------------------------------------------------------------- data
  // TE-06: the catalogue for this register's store is kept in the local store
  // and used when the server cannot be reached.
  const catalogKey = `catalog:${state.me.tenant.id}:${register.store_id}`;
  let products = [];
  try {
    products = await api(`/products?store_id=${register.store_id}&till=1`);
    setSnapshot(catalogKey, products).catch(() => {});
  } catch (err) {
    if (!err.network) throw err;
    products = getSnapshot(catalogKey) || getSnapshot(`catalog:${state.me.tenant.id}:legacy`) || [];
    toast(products.length ? 'Offline: using the saved product list' : 'Offline, and no product list is saved on this device yet', '');
  }
  const byId = new Map(products.map((p) => [p.id, p]));
  // US-502: a card terminal paired to this register takes the card payments.
  let cardTerminal = null;
  api('/card-payments/terminals').then((ts) => { cardTerminal = ts.find((t) => t.register_id === register.id) || null; }).catch(() => {});
  // US-1005: find the hardware helper and its devices; report them for support.
  hardware.report(register.id).catch(() => {});
  const categories = [...new Map(products.filter((p) => p.category_id)
    .map((p) => [p.category_id, { id: p.category_id, name: p.category_name, color: p.category_color }])).values()];

  let shift = null;
  let shiftKnown = false;
  try {
    shift = await api(`/shifts/current?register_id=${register.id}`);
    shiftKnown = true;
  } catch (err) {
    if (!err.network) throw err;
  }

  const basketKey = tenantKey(`basket.${register.id}`);
  let basket = JSON.parse(localStorage.getItem(basketKey) || 'null') || emptyBasket();
  basket.lines = basket.lines.filter((l) => byId.has(l.product_id));
  let activeCategory = null;
  let query = '';

  function emptyBasket() {
    return { lines: [], basket_discount_pct: 0, customer_email: '', customer: null, redeem_points: 0, table: null };
  }
  // US-306: the store's price list, and the customer's if they have one.
  const storeListId = state.me.stores.find((st) => st.id === register.store_id)?.price_list_id || null;
  const priceOf = (p) => resolvePrice(p, { customerListId: basket.customer?.price_list_id, storeListId }).cents;
  const loyalty = () => (state.me.tenant.loyalty_enabled ? state.me.tenant : null);
  function saveBasket() {
    localStorage.setItem(basketKey, JSON.stringify(basket));
  }
  function pricedLines(lines = basket.lines) {
    return lines.map((l) => {
      const p = byId.get(l.product_id);
      const mods = applyModifiers(p, l.modifier_ids || []);
      return {
        ...l, name: p.variant_name ? `${p.name} (${p.variant_name})` : p.name, sku: p.sku,
        unit_price_cents: Math.max(0, priceOf(p) + (mods.extra_cents || 0)), unit_cost_cents: p.cost_cents,
        modifiers: mods.chosen || [], category_name: p.category_name || '',
        tax_name: p.tax_name || '', tax_rate: Number(p.tax_rate) || 0, tax_inclusive: Boolean(p.tax_inclusive),
      };
    });
  }
  // US-703: the most points this customer may use on the basket right now.
  function maxPoints() {
    if (!basket.customer || !loyalty()) return 0;
    return maxRedeemablePoints(rewardBase(pricedLines(), { basket_discount_pct: basket.basket_discount_pct }),
      basket.customer.points_balance, loyalty());
  }
  function priced() {
    // The basket can shrink after points are chosen; never use more than allowed.
    if (basket.redeem_points && basket.redeem_points > maxPoints()) basket.redeem_points = 0;
    const reward = Math.round((basket.redeem_points || 0) * Number(state.me.tenant.loyalty_point_value_cents || 0));
    return computeBasket(pricedLines(), { basket_discount_pct: basket.basket_discount_pct, reward_cents: reward });
  }

  // ---------------------------------------------------------------- layout
  root.innerHTML = `
    <div class="pos">
      <section class="pos-catalog">
        <form class="pos-search" data-search>
          <input type="search" placeholder="Scan a barcode or search products…" autocomplete="off" data-q aria-label="Search or scan">
        </form>
        <div class="chips" data-chips></div>
        <div class="tiles" data-tiles></div>
      </section>
      <aside class="basket">
        <div class="basket-head">
          <div><b>${esc(register.name)}</b> <span class="muted small">${esc(storeName(register.store_id))}</span>
            <span data-table-tag></span></div>
          <div class="row">
            <button class="btn sm ghost" data-change-reg title="Use this device as another register">Change</button>
          </div>
        </div>
        <div data-shift-gate></div>
        <div class="basket-lines" data-lines></div>
        <div class="basket-totals" data-totals></div>
        <div class="basket-actions">
          <button class="btn" data-hold>Hold</button>
          <button class="btn" data-recall>Recall</button>
          <button class="btn danger" data-void>Void</button>
        </div>
        <div class="basket-actions" style="padding-top:0">
          <button class="btn" data-discount>Discount</button>
          <button class="btn" data-customer>Customer</button>
          <button class="btn" data-clear-disc>No disc.</button>
        </div>
        <div class="basket-pay"><button class="btn primary lg block" data-pay>Pay</button></div>
      </aside>
    </div>`;

  const $ = (s) => root.querySelector(s);
  const qInput = $('[data-q]');

  function drawChips() {
    $('[data-chips]').innerHTML = [`<button class="chip ${activeCategory ? '' : 'active'}" data-cat="">All</button>`,
      ...categories.map((c) => `<button class="chip ${activeCategory === c.id ? 'active' : ''}" data-cat="${c.id}">${esc(c.name)}</button>`)].join('');
  }

  function visibleProducts() {
    const q = query.trim().toLowerCase();
    return products.filter((p) => (!activeCategory || p.category_id === activeCategory)
      && (!q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q) || (p.barcode || '').includes(q)
        || (p.variant_name || '').toLowerCase().includes(q)));
  }

  // US-601: quantity on hand in this store (as of the last catalog load).
  function stockTag(p) {
    if (p.stock_qty == null) return '';
    if (p.stock_qty <= 0) return '<span class="stock-tag out">Out of stock</span>';
    if (p.reorder_point != null && p.stock_qty <= p.reorder_point) return `<span class="stock-tag low">${p.stock_qty} left</span>`;
    return `<span class="stock-tag">${p.stock_qty} in stock</span>`;
  }

  function drawTiles() {
    const list = visibleProducts();
    $('[data-tiles]').innerHTML = list.length ? list.map((p) => `
      <button class="tile" data-pid="${p.id}" style="--tile:${esc(p.category_color || '#0b6e4f')}">
        <span><b>${esc(p.name)}</b>${p.variant_name ? `<div class="variant">${esc(p.variant_name)}</div>` : ''}</span>
        <span class="price">${money(priceOf(p))}${stockTag(p)}</span>
      </button>`).join('') : '<div class="empty">No products match.</div>';
  }

  function drawBasket() {
    const b = priced();
    // US-1005: the customer display shows the last item and the total.
    const lastLine = b.lines.at(-1);
    hardware.showCustomer(b.lines.length ? [lastLine ? `${lastLine.qty} x ${lastLine.name}` : '', `TOTAL ${money(b.total_cents)}`] : ['Welcome', '']);
    const lines = $('[data-lines]');
    lines.innerHTML = b.lines.length ? b.lines.map((l, i) => `
      <div class="bline" data-line="${i}">
        <div>
          <div class="name">${esc(l.name)}</div>
          ${l.modifiers.length ? `<div class="meta">${l.modifiers.map((m) => esc(m.name)).join(', ')}</div>` : ''}
          <div class="meta">${money(l.unit_price_cents)} each${l.discount_cents ? ` · −${money(l.discount_cents)} discount` : ''}</div>
        </div>
        <div class="num"><b>${money(l.total_cents)}</b></div>
        <div class="qty">
          <button class="qty-btn" data-dec="${i}" aria-label="Less">−</button>
          <b>${l.qty}</b>
          <button class="qty-btn" data-inc="${i}" aria-label="More">+</button>
        </div>
        <div class="meta num">${l.discount_pct ? `${l.discount_pct}% off` : ''}</div>
      </div>`).join('') : '<div class="empty">Scan or tap a product to start a sale.</div>';
    $('[data-totals]').innerHTML = `
      <div class="line"><span>Subtotal</span><span>${money(b.subtotal_cents)}</span></div>
      ${b.discount_cents - b.reward_cents ? `<div class="line"><span>Discount${basket.basket_discount_pct ? ` (${basket.basket_discount_pct}% basket)` : ''}</span><span>−${money(b.discount_cents - b.reward_cents)}</span></div>` : ''}
      ${b.reward_cents ? `<div class="line"><span>Points used (${basket.redeem_points})</span><span>−${money(b.reward_cents)}</span></div>` : ''}
      <div class="line"><span>Tax</span><span>${money(b.tax_cents)}</span></div>
      ${customerLine(b)}
      ${basket.customer_email ? `<div class="line muted small"><span>Receipt to</span><span>${esc(basket.customer_email)}</span></div>` : ''}
      <div class="line grand"><span>Total</span><span>${money(b.total_cents)}</span></div>`;
    $('[data-totals]').querySelector('[data-points]')?.addEventListener('click', togglePoints);
    $('[data-totals]').querySelector('[data-cust-open]')?.addEventListener('click', openCustomer);
    $('[data-customer]').textContent = basket.customer ? 'Change customer' : 'Customer';
    // US-409: a table's bill brought over from Tables.
    $('[data-table-tag]').innerHTML = basket.table ? `<span class="badge brand">Bill: ${esc(basket.table.name)}</span>
      <button class="btn sm ghost" data-table-back title="Back to the table without paying">Back to table</button>` : '';
    $('[data-table-back]')?.addEventListener('click', () => {
      const t = basket.table;
      basket = emptyBasket();
      saveBasket();
      location.hash = `#/tables/${t.order_id}`;
    });
    $('[data-pay]').textContent = b.lines.length ? `Pay ${money(b.total_cents)}` : 'Pay';
    $('[data-pay]').disabled = !b.lines.length || (shiftKnown && !shift);
    saveBasket();
  }

  // US-701 / US-703: who the sale is for, their points, and the option to use them.
  function customerLine(b) {
    const c = basket.customer;
    if (!c) return '';
    const l = loyalty();
    const max = maxPoints();
    const earn = l ? pointsEarned(b.total_cents, l) : 0;
    return `<div class="line cust-line"><span><button class="linkish" data-cust-open>${esc(c.name)}</button>
        ${c.price_list_name ? `<span class="badge">${esc(c.price_list_name)} prices</span>` : ''}
        ${l ? `<span class="muted small">· ${c.points_balance} pts${earn ? ` · earns ${earn}` : ''}</span>` : ''}</span>
      ${l && (max || basket.redeem_points) ? `<button class="btn sm ${basket.redeem_points ? 'active' : ''}" data-points>
        ${basket.redeem_points ? 'Don\'t use points' : `Use ${max} pts (−${money(Math.round(max * Number(l.loyalty_point_value_cents)))})`}</button>` : ''}</div>`;
  }
  function togglePoints() {
    basket.redeem_points = basket.redeem_points ? 0 : maxPoints();
    drawBasket();
  }

  function setCustomer(c) {
    const prevEmail = basket.customer?.email || '';
    basket.customer = c ? { id: c.id, name: c.name, phone: c.phone, email: c.email, points_balance: c.points_balance,
      marketing_consent: c.marketing_consent, price_list_id: c.price_list_id || null, price_list_name: c.price_list_name || '' } : null;
    basket.redeem_points = 0;
    // Default the e-receipt to the customer's email, without overwriting one typed by hand.
    if (!basket.customer_email || basket.customer_email === prevEmail) basket.customer_email = c?.email || '';
    drawBasket();
    drawTiles(); // a customer's price list changes the prices shown
  }

  function openCustomer() {
    const cur = basket.customer;
    modal({
      title: 'Customer',
      body: `<div class="stack">
        ${cur ? `<div class="card stack" style="padding:.75rem">
          <div class="row between"><span><b>${esc(cur.name)}</b><br><span class="muted small">${esc([cur.phone, cur.email].filter(Boolean).join(' · '))}</span></span>
            <button class="btn sm" data-detach>Remove from sale</button></div>
          ${loyalty() ? `<div class="small">Points balance: <b>${cur.points_balance}</b></div>` : ''}
          <label class="checkbox"><input type="checkbox" data-consent ${cur.marketing_consent ? 'checked' : ''}>
            Agrees to receive offers and news</label></div>` : ''}
        <input type="search" data-cq placeholder="Search by name, phone or email" autocomplete="off" aria-label="Find a customer">
        <div class="choice-list" data-results></div>
        <details data-new-wrap><summary>Add a new customer</summary>
          <form class="stack" data-new style="margin-top:.5rem">
            <label class="field"><span>Name</span><input name="name" required maxlength="120"></label>
            <div class="form-grid">
              <label class="field"><span>Phone</span><input name="phone" type="tel" maxlength="40"></label>
              <label class="field"><span>Email</span><input name="email" type="email" maxlength="200"></label>
            </div>
            <label class="checkbox"><input type="checkbox" name="marketing_consent"> The customer agrees to receive offers and news</label>
            <p class="muted small">Ask first; leave this unticked unless they say yes.</p>
            <div data-dupes></div>
            <p class="error-text" data-err></p>
            <div class="row end"><button class="btn primary" data-create>Add and attach</button></div>
          </form></details>
        <label class="field"><span>Email the receipt to</span><input type="email" data-email value="${esc(basket.customer_email)}"></label>
      </div>`,
      foot: '<button class="btn" data-close>Close</button><button class="btn primary" data-ok>Done</button>',
      onOpen: (el, close) => {
        const q = el.querySelector('[data-cq]');
        const results = el.querySelector('[data-results]');
        const form = el.querySelector('[data-new]');
        let timer;
        let found = [];
        const search = async () => {
          const term = q.value.trim();
          if (term.length < 2) { results.innerHTML = ''; return; }
          try {
            found = await api(`/customers?q=${encodeURIComponent(term)}`);
            results.innerHTML = found.length ? found.map((c, i) => `<button class="btn" data-pick="${i}"><span><b>${esc(c.name)}</b><br>
              <span class="muted small">${esc([c.phone, c.email].filter(Boolean).join(' · '))}${loyalty() ? ` · ${c.points_balance} pts` : ''}</span></span></button>`).join('')
              : '<div class="muted small">No customers found. Add them below.</div>';
            if (!found.length) {
              el.querySelector('[data-new-wrap]').open = true;
              if (/\d{6,}/.test(term.replace(/\D/g, '')) && !/[a-z]/i.test(term)) form.phone.value = term;
              else if (term.includes('@')) form.email.value = term;
              else form.name.value = term;
            }
          } catch (err) {
            results.innerHTML = `<div class="error-text">${esc(err.network ? 'Customer search needs a connection.' : err.message)}</div>`;
          }
        };
        q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 250); });
        results.addEventListener('click', (e) => {
          const b = e.target.closest('[data-pick]');
          if (!b) return;
          setCustomer(found[Number(b.dataset.pick)]);
          basket.customer_email = el.querySelector('[data-email]').value.trim() || basket.customer_email;
          close();
          drawBasket();
        });
        el.querySelector('[data-detach]')?.addEventListener('click', () => { setCustomer(null); close(); });
        el.querySelector('[data-consent]')?.addEventListener('change', async (e) => {
          try {
            await api(`/customers/${cur.id}/consent`, { method: 'POST', body: { consented: e.target.checked, source: 'till' } });
            cur.marketing_consent = e.target.checked;
            saveBasket();
            toast(e.target.checked ? 'Consent recorded' : 'Consent withdrawn', 'ok');
          } catch (err) { e.target.checked = !e.target.checked; errorToast(err); }
        });
        const create = async (force) => {
          if (!form.reportValidity()) return;
          const body = { name: form.name.value, phone: form.phone.value, email: form.email.value,
            marketing_consent: form.marketing_consent.checked, source: 'till', force };
          try {
            const c = await api('/customers', { method: 'POST', body });
            setCustomer(c);
            close();
            toast(`${c.name} added`, 'ok');
          } catch (err) {
            if (err.status === 409 && err.data?.duplicates) {
              found = err.data.duplicates;
              el.querySelector('[data-dupes]').innerHTML = `<div class="banner warn stack small" style="border-radius:var(--radius)">
                <b>This might be someone you already have:</b>
                ${found.map((c, i) => `<div class="row between"><span>${esc(c.name)} <span class="muted">${esc([c.phone, c.email].filter(Boolean).join(' · '))}</span></span>
                  <button type="button" class="btn sm" data-use="${i}">Use this one</button></div>`).join('')}
                <div><button type="button" class="btn sm" data-force>No, add a new customer</button></div></div>`;
              el.querySelector('[data-force]').addEventListener('click', () => create(true));
              el.querySelectorAll('[data-use]').forEach((b) => b.addEventListener('click', async () => {
                try {
                  // The duplicate list is short; fetch the full row (points, consent) through search.
                  const rows = await api(`/customers?q=${encodeURIComponent(found[b.dataset.use].email || found[b.dataset.use].phone || found[b.dataset.use].name)}`);
                  setCustomer(rows.find((r) => r.id === found[b.dataset.use].id) || found[b.dataset.use]);
                  close();
                } catch (e2) { errorToast(e2); }
              }));
            } else {
              el.querySelector('[data-err]').textContent = err.network ? 'Adding a customer needs a connection.' : err.message;
            }
          }
        };
        form.addEventListener('submit', (e) => { e.preventDefault(); create(false); });
        el.querySelector('[data-ok]').addEventListener('click', () => {
          basket.customer_email = el.querySelector('[data-email]').value.trim();
          close();
          drawBasket();
        });
        setTimeout(() => q.focus(), 0);
      },
    });
  }

  function drawShiftGate() {
    const gate = $('[data-shift-gate]');
    if (!shiftKnown || shift) { gate.innerHTML = ''; return; }
    gate.innerHTML = `
      <form class="card" style="margin:.75rem" data-open-shift>
        <h3>Open a shift to start selling</h3>
        <p class="muted small">Count the cash in the drawer and enter it as the opening float.</p>
        <div class="row"><input type="text" inputmode="decimal" name="float" placeholder="0.00" required class="grow" aria-label="Opening float">
        <button class="btn primary">Open shift</button></div>
      </form>`;
    gate.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const cents = toCents(e.target.float.value);
      if (!(cents >= 0)) return toast('Enter the opening float', 'error');
      try {
        shift = await api('/shifts/open', { method: 'POST', body: { register_id: register.id, opening_float_cents: cents } });
        toast('Shift opened', 'ok');
        drawShiftGate();
        drawBasket();
      } catch (err) { errorToast(err); }
    });
  }

  function addProduct(id, qty = 1) {
    const p = byId.get(id);
    // US-305: products with options ask for them first.
    if (p.modifier_groups?.length) return chooseModifiers(p, [], (ids) => addLine(id, qty, ids));
    addLine(id, qty, []);
  }
  function addLine(id, qty, modifierIds) {
    const key = [...modifierIds].sort().join(',');
    const existing = basket.lines.find((l) => l.product_id === id && !l.discount_pct
      && [...(l.modifier_ids || [])].sort().join(',') === key);
    if (existing) existing.qty += qty;
    else basket.lines.push({ product_id: id, qty, discount_pct: 0, modifier_ids: modifierIds });
    drawBasket();
    $('[data-lines]').scrollTop = $('[data-lines]').scrollHeight;
  }

  function chooseModifiers(p, preset, done) {
    pickModifiers(p, { preset, basePrice: priceOf(p) }).then((r) => { if (r) done(r.ids); });
  }

  // ---------------------------------------------------------------- events
  $('[data-search]').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = qInput.value.trim();
    if (!q) return;
    // Barcode scanners type the code then Enter: exact barcode/SKU match adds it.
    const exact = products.find((p) => p.barcode === q || p.sku.toLowerCase() === q.toLowerCase());
    const list = visibleProducts();
    const hit = exact || (list.length === 1 ? list[0] : null);
    if (hit) {
      addProduct(hit.id);
      qInput.value = '';
      query = '';
      drawTiles();
    } else {
      toast(`No product found for "${q}"`, 'error');
    }
  });
  qInput.addEventListener('input', () => { query = qInput.value; drawTiles(); });
  $('[data-chips]').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    activeCategory = b.dataset.cat || null;
    drawChips();
    drawTiles();
  });
  $('[data-tiles]').addEventListener('click', (e) => {
    const t = e.target.closest('[data-pid]');
    if (t) addProduct(t.dataset.pid);
  });
  $('[data-lines]').addEventListener('click', (e) => {
    const inc = e.target.closest('[data-inc]');
    const dec = e.target.closest('[data-dec]');
    if (inc) { basket.lines[inc.dataset.inc].qty++; return drawBasket(); }
    if (dec) {
      const l = basket.lines[dec.dataset.dec];
      if (l.qty > 1) l.qty--;
      else removeLine(Number(dec.dataset.dec));
      return drawBasket();
    }
    const row = e.target.closest('[data-line]');
    if (row) editLine(Number(row.dataset.line));
  });

  function removeLine(i) {
    const [l] = basket.lines.splice(i, 1);
    if (l) recordRemoval({ product_id: l.product_id, qty: l.qty, register_id: currentRegister()?.id, at: new Date().toISOString() });
  }

  function editLine(i) {
    const l = basket.lines[i];
    const p = byId.get(l.product_id);
    const m = modal({
      title: p.variant_name ? `${p.name} (${p.variant_name})` : p.name,
      body: `<form class="stack" data-f>
        <div class="form-grid">
          <label class="field"><span>Quantity</span><input type="number" name="qty" min="1" step="1" value="${l.qty}"></label>
          <label class="field"><span>Line discount (%)</span><input type="number" name="disc" min="0" max="100" step="0.5" value="${l.discount_pct || 0}"></label>
        </div>
        <p class="muted small">Discounts above your limit need a manager's approval at payment.</p></form>`,
      foot: `<button class="btn danger" data-remove>Remove item</button>${p.modifier_groups?.length ? '<button class="btn" data-options>Options</button>' : ''}
        <span class="grow"></span><button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>`,
      onOpen: (el, close) => {
        el.querySelector('[data-options]')?.addEventListener('click', () => {
          close();
          chooseModifiers(p, l.modifier_ids || [], (ids) => { l.modifier_ids = ids; drawBasket(); });
        });
        el.querySelector('[data-remove]').addEventListener('click', () => { removeLine(i); close(); drawBasket(); });
        el.querySelector('[data-save]').addEventListener('click', () => {
          const f = el.querySelector('[data-f]');
          const qty = Math.max(1, Math.floor(Number(f.qty.value) || 1));
          const disc = Math.min(100, Math.max(0, Number(f.disc.value) || 0));
          Object.assign(l, { qty, discount_pct: disc });
          close();
          drawBasket();
        });
      },
    });
    return m;
  }

  $('[data-discount]').addEventListener('click', () => {
    modal({
      title: 'Basket discount',
      body: `<div class="row">${[5, 10, 15, 20].map((p) => `<button class="btn" data-p="${p}">${p}%</button>`).join('')}</div>
        <label class="field" style="margin-top:1rem"><span>Custom (%)</span><input type="number" min="0" max="100" step="0.5" data-custom value="${basket.basket_discount_pct || ''}"></label>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-apply>Apply</button>',
      onOpen: (el, close) => {
        const apply = (v) => { basket.basket_discount_pct = Math.min(100, Math.max(0, Number(v) || 0)); close(); drawBasket(); };
        el.querySelectorAll('[data-p]').forEach((b) => b.addEventListener('click', () => apply(b.dataset.p)));
        el.querySelector('[data-apply]').addEventListener('click', () => apply(el.querySelector('[data-custom]').value));
      },
    });
  });
  $('[data-clear-disc]').addEventListener('click', () => {
    basket.basket_discount_pct = 0;
    basket.lines.forEach((l) => { l.discount_pct = 0; });
    drawBasket();
  });
  $('[data-customer]').addEventListener('click', openCustomer);

  // US-404: hold & recall
  $('[data-hold]').addEventListener('click', async () => {
    if (!basket.lines.length) return toast('The basket is empty');
    const label = prompt('Name this basket (e.g. customer name):', '') ?? null;
    if (label === null) return;
    try {
      await api('/sales/held', { method: 'POST', body: { register_id: register.id, label, payload: basket } });
      basket = emptyBasket();
      drawBasket();
      toast('Basket held', 'ok');
    } catch (err) { errorToast(err); }
  });
  $('[data-recall]').addEventListener('click', async () => {
    let held;
    try { held = await api(`/sales/held/list?register_id=${register.id}`); } catch (err) { return errorToast(err); }
    modal({
      title: 'Recall a held basket',
      body: held.length ? `<div class="choice-list">${held.map((h) => `
        <button class="btn" data-h="${h.id}"><span><b>${esc(h.label)}</b><br>
          <span class="muted small">${h.payload.lines.length} item(s) · ${esc(h.cashier_name)} · ${new Date(h.created_at).toLocaleTimeString()}</span></span></button>`).join('')}</div>`
        : '<div class="empty">No held baskets on this register.</div>',
      onOpen: (el, close) => el.querySelectorAll('[data-h]').forEach((b) => b.addEventListener('click', async () => {
        if (basket.lines.length && !(await confirmDialog('Replace basket?', 'The current basket will be cleared.'))) return;
        try {
          const row = await api(`/sales/held/${b.dataset.h}`, { method: 'DELETE' });
          basket = { ...emptyBasket(), ...row.payload };
          basket.lines = basket.lines.filter((l) => byId.has(l.product_id));
          close();
          drawBasket();
        } catch (err) { errorToast(err); }
      })),
    });
  });

  // US-406: void
  $('[data-void]').addEventListener('click', async () => {
    if (!basket.lines.length) return;
    const b = priced();
    const reason = prompt('Reason for voiding this basket:', '');
    if (reason === null) return;
    api('/sales/void', { method: 'POST', body: {
      register_id: register.id, reason, total_cents: b.total_cents,
      lines: b.lines.map((l) => ({ sku: l.sku, qty: l.qty })),
    } }).catch(() => {});
    basket = emptyBasket();
    drawBasket();
    toast('Basket voided');
  });

  $('[data-change-reg]').addEventListener('click', () => chooseRegister(root, true));
  $('[data-pay]').addEventListener('click', () => pay());

  // ---------------------------------------------------------------- split by item (US-408)
  // Each person pays for their own items and gets their own receipt; what is
  // left stays in the basket for the next person.
  function splitByItem() {
    if (!basket.lines.length) return;
    const all = priced();
    const take = basket.lines.map(() => 0);
    modal({
      title: 'Split the bill by item',
      body: `<p class="muted small">Choose what this person is paying for.</p>
        <div class="stack" data-split></div>
        <div class="row between" style="margin-top:.75rem"><b>This person pays</b><b data-split-total></b></div>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn" data-all-half>Half of each</button><button class="btn primary lg" data-go>Take payment</button>',
      onOpen: (el, close) => {
        const subset = () => basket.lines.map((l, i) => ({ ...l, qty: take[i] })).filter((l) => l.qty > 0);
        const draw = () => {
          el.querySelector('[data-split]').innerHTML = all.lines.map((l, i) => `<div class="row between">
            <span>${esc(l.name)}${l.modifiers.length ? ` <span class="muted small">${l.modifiers.map((m) => esc(m.name)).join(', ')}</span>` : ''}
              <span class="muted small">· ${money(l.unit_price_cents)} each</span></span>
            <span class="qty"><button class="qty-btn" data-sdec="${i}" aria-label="Less">−</button>
              <b>${take[i]} / ${l.qty}</b><button class="qty-btn" data-sinc="${i}" aria-label="More">+</button></span></div>`).join('');
          const part = subset();
          el.querySelector('[data-split-total]').textContent = money(part.length
            ? computeBasket(pricedLines(part), { basket_discount_pct: basket.basket_discount_pct }).total_cents : 0);
          el.querySelector('[data-go]').disabled = !part.length;
        };
        el.querySelector('[data-split]').addEventListener('click', (e) => {
          const inc = e.target.closest('[data-sinc]');
          const dec = e.target.closest('[data-sdec]');
          if (inc) take[inc.dataset.sinc] = Math.min(basket.lines[inc.dataset.sinc].qty, take[inc.dataset.sinc] + 1);
          if (dec) take[dec.dataset.sdec] = Math.max(0, take[dec.dataset.sdec] - 1);
          draw();
        });
        el.querySelector('[data-all-half]').addEventListener('click', () => {
          basket.lines.forEach((l, i) => { take[i] = Math.floor(l.qty / 2); });
          draw();
        });
        el.querySelector('[data-go]').addEventListener('click', () => {
          const part = [...take];
          close();
          pay(part);
        });
        draw();
      },
    });
  }

  // ---------------------------------------------------------------- payment (US-501, US-408)
  // `part` (split by item) is how many of each basket line this payment covers.
  function pay(part = null) {
    const partLines = part ? basket.lines.map((l, i) => ({ ...l, qty: part[i] })).filter((l) => l.qty > 0) : null;
    if (part && partLines.length && partLines.length === basket.lines.length
      && partLines.every((l, i) => l.qty === basket.lines[i].qty)) return pay(); // the whole basket after all
    const b = partLines ? computeBasket(pricedLines(partLines), { basket_discount_pct: basket.basket_discount_pct }) : priced();
    if (!b.lines.length) return;
    const tenders = [];
    let method = 'cash';
    const quick = cashSuggestions(b.total_cents);

    // US-1304: requests to the customer's phone can be switched off; a reference typed in still works.
    const momoRequests = state.me.features?.mobile_money_requests !== false;
    modal({
      title: partLines ? 'Take payment: split bill' : 'Take payment',
      body: `
        ${partLines ? `<p class="muted small">This payment covers ${partLines.reduce((s, l) => s + l.qty, 0)} item(s); the rest stays in the basket.</p>` : ''}
        <div class="row between"><span class="muted">Amount due</span><span class="due" data-due></span></div>
        <div data-tenders class="stack small" style="margin:.5rem 0"></div>
        <div class="pay-methods" style="margin:.75rem 0">
          ${['cash', 'card', 'mobile_money'].map((m) => `<button class="btn ${m === 'cash' ? 'active' : ''}" data-m="${m}">${methodName(m)}</button>`).join('')}
        </div>
        <label class="field"><span data-amount-label>Cash received</span><input type="text" inputmode="decimal" data-amount></label>
        <div class="quick-cash" data-quick style="margin-top:.5rem"></div>
        <div class="stack hidden" data-momo style="margin-top:.5rem">
          <div class="form-grid ${momoRequests ? '' : 'hidden'}">
            <label class="field"><span>Customer's mobile money number</span>
              <input type="tel" data-momo-phone value="${esc(basket.customer?.phone || '')}" autocomplete="off"></label>
            <label class="field"><span>Network</span><select data-momo-net>
              ${['MTN', 'Telecel', 'AirtelTigo', 'M-Pesa', 'Airtel', 'Other'].map((n) => `<option>${n}</option>`).join('')}</select></label>
          </div>
          <button class="btn primary ${momoRequests ? '' : 'hidden'}" data-momo-send>Send payment request to phone</button>
          <p class="small" data-momo-status></p>
          <label class="checkbox small ${momoRequests ? '' : 'hidden'}"><input type="checkbox" data-momo-manual ${momoRequests ? '' : 'checked'}> Already paid another way (e.g. to the shop's number): type the reference instead</label>
        </div>
        <div class="stack hidden" data-cardterm style="margin-top:.5rem">
          <button class="btn primary" data-card-send>Send to card terminal</button>
          <p class="small" data-card-status role="status"></p>
          <div class="row small hidden" data-card-sim><span class="muted">Demo terminal:</span>
            <button class="btn sm" data-sim="approve">Tap card</button><button class="btn sm" data-sim="decline">Decline</button></div>
        </div>
        <label class="field hidden" data-ref-wrap style="margin-top:.5rem"><span>Reference (optional; type DECLINE to simulate a decline)</span>
          <input type="text" data-ref></label>
        <p class="muted small" data-change></p>
        <div class="row small" style="margin-top:.5rem"><span class="muted">Split evenly:</span>
          ${[2, 3, 4, 5].map((n) => `<button class="btn sm" data-even="${n}">÷${n}</button>`).join('')}
          ${partLines || basket.lines.length < 2 && !(basket.lines[0]?.qty > 1) ? '' : '<button class="btn sm" data-by-item>By item…</button>'}</div>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn" data-add>Split: add tender</button><button class="btn primary lg" data-complete>Complete sale</button>',
      onOpen: (el, close) => {
        const amount = el.querySelector('[data-amount]');
        const remaining = () => b.total_cents - tenders.reduce((s, t) => s + t.amount_cents, 0);
        const draw = () => {
          const rem = Math.max(0, remaining());
          el.querySelector('[data-due]').textContent = money(rem);
          el.querySelector('[data-tenders]').innerHTML = tenders.map((t, i) => `
            <div class="row between"><span>${methodName(t.method)} ${esc(t.reference || '')}</span>
            <span>${money(t.amount_cents)} <button class="btn sm ghost" data-rm="${i}">✕</button></span></div>`).join('');
          el.querySelectorAll('.pay-methods .btn').forEach((x) => x.classList.toggle('active', x.dataset.m === method));
          el.querySelector('[data-amount-label]').textContent = method === 'cash' ? 'Cash received' : 'Amount';
          const manualMomo = el.querySelector('[data-momo-manual]').checked;
          el.querySelector('[data-momo]').classList.toggle('hidden', method !== 'mobile_money');
          el.querySelector('[data-cardterm]').classList.toggle('hidden', !(method === 'card' && cardTerminal));
          el.querySelector('[data-ref-wrap]').classList.toggle('hidden', method === 'cash' || (method === 'mobile_money' && !manualMomo)
            || (method === 'card' && Boolean(cardTerminal)));
          el.querySelector('[data-quick]').innerHTML = method === 'cash'
            ? [rem, ...quick.filter((q) => q > rem)].slice(0, 5).map((c) => `<button class="btn sm" data-qc="${c}">${money(c)}</button>`).join('') : '';
          amount.value = fromCents(rem);
          showChange();
        };
        const showChange = () => {
          const v = toCents(amount.value);
          const rem = remaining();
          el.querySelector('[data-change]').textContent = method === 'cash' && v > rem ? `Change due: ${money(v - rem)}` : '';
        };
        const current = () => ({ method, amount_cents: toCents(amount.value), reference: el.querySelector('[data-ref]').value.trim() });
        amount.addEventListener('input', showChange);
        el.querySelectorAll('[data-m]').forEach((x) => x.addEventListener('click', () => { method = x.dataset.m; draw(); }));
        el.querySelector('[data-quick]').addEventListener('click', (e) => {
          const q = e.target.closest('[data-qc]');
          if (q) { amount.value = fromCents(Number(q.dataset.qc)); showChange(); }
        });
        el.querySelector('[data-tenders]').addEventListener('click', (e) => {
          const rm = e.target.closest('[data-rm]');
          if (rm) { tenders.splice(Number(rm.dataset.rm), 1); draw(); }
        });
        // Even split: each person's share; the last one pays whatever is left.
        el.querySelectorAll('[data-even]').forEach((x) => x.addEventListener('click', () => {
          const share = Math.ceil(b.total_cents / Number(x.dataset.even));
          amount.value = fromCents(Math.min(share, Math.max(0, remaining())));
          showChange();
          toast(`${x.dataset.even} people: ${money(share)} each. Add each person's payment with "Split: add tender".`);
        }));
        el.querySelector('[data-by-item]')?.addEventListener('click', () => { close(); splitByItem(); });
        // US-503: ask the customer's phone for the money and wait for the provider to confirm.
        const momoWaiting = () => method === 'mobile_money' && !el.querySelector('[data-momo-manual]').checked;
        el.querySelector('[data-momo-manual]').addEventListener('change', draw);
        el.querySelector('[data-momo-send]').addEventListener('click', async (e) => {
          const status = el.querySelector('[data-momo-status]');
          const amt = Math.min(toCents(amount.value), remaining());
          if (!(amt > 0)) return toast('Enter the amount to request', 'error');
          e.target.disabled = true;
          try {
            let r = await api('/momo/requests', { method: 'POST', body: { register_id: register.id, amount_cents: amt,
              phone: el.querySelector('[data-momo-phone]').value, network: el.querySelector('[data-momo-net]').value } });
            status.textContent = `Waiting for the customer to approve ${money(amt)} on their phone…`;
            const started = Date.now();
            while (r.status === 'pending' && el.isConnected && Date.now() - started < 6 * 60_000) {
              await new Promise((ok) => setTimeout(ok, 1500));
              r = await api(`/momo/requests/${r.id}`);
            }
            if (!el.isConnected) return;
            if (r.status === 'successful') {
              tenders.push({ method: 'mobile_money', amount_cents: r.amount_cents, reference: r.provider_ref, momo_request_id: r.id });
              status.textContent = '';
              toast(`Mobile money received: ${money(r.amount_cents)}`, 'ok');
              draw();
              if (remaining() <= 0) el.querySelector('[data-complete]').click();
            } else {
              status.innerHTML = `<span class="error-text">${esc(r.status === 'pending' ? 'No answer from the customer yet. Try again, or take another payment method.'
                : r.failure_reason || 'The payment did not go through')}</span>`;
            }
          } catch (err) {
            status.innerHTML = `<span class="error-text">${esc(err.network ? 'Mobile money needs a connection. If the customer has paid, tick the box below and type the reference.' : err.message)}</span>`;
          } finally { e.target.disabled = false; }
        });
        // US-502: the terminal takes the card; the gateway confirms; only then is it a tender.
        const cardWaiting = () => method === 'card' && Boolean(cardTerminal);
        let cardIntent = null;
        el.querySelector('[data-card-sim]').addEventListener('click', async (e) => {
          const o = e.target.closest('[data-sim]')?.dataset.sim;
          if (o && cardIntent) await api(`/card-payments/intents/${cardIntent}/simulate`, { method: 'POST', body: { outcome: o } }).catch(errorToast);
        });
        el.querySelector('[data-card-send]').addEventListener('click', async (e) => {
          const status = el.querySelector('[data-card-status]');
          const amt = Math.min(toCents(amount.value), remaining());
          if (!(amt > 0)) return toast('Enter the card amount', 'error');
          e.target.disabled = true;
          try {
            let r = await api('/card-payments/intents', { method: 'POST', body: { register_id: register.id, amount_cents: amt } });
            cardIntent = r.id;
            status.textContent = `Ask the customer to tap, insert or swipe their card for ${money(amt)} on ${cardTerminal.label}…`;
            el.querySelector('[data-card-sim]').classList.toggle('hidden', !r.simulated);
            const started = Date.now();
            while (r.status === 'processing' && el.isConnected && Date.now() - started < 3 * 60_000) {
              await new Promise((ok) => setTimeout(ok, 1000));
              r = await api(`/card-payments/intents/${r.id}${Date.now() - started > 20_000 ? '?sync=1' : ''}`);
            }
            if (!el.isConnected) return;
            el.querySelector('[data-card-sim]').classList.add('hidden');
            if (r.status === 'succeeded') {
              tenders.push({ method: 'card', amount_cents: r.amount_cents, reference: `${r.card_brand.toUpperCase()} •••• ${r.card_last4}`, intent_id: r.id });
              status.textContent = '';
              toast(`Card approved: ${money(r.amount_cents)}`, 'ok');
              draw();
              if (remaining() <= 0) el.querySelector('[data-complete]').click();
            } else {
              if (r.status === 'processing') await api(`/card-payments/intents/${r.id}/cancel`, { method: 'POST' }).catch(() => {});
              status.innerHTML = `<span class="error-text">${esc(r.status === 'processing' ? 'No card was presented. Try again or take another payment method.'
                : r.failure_reason || 'The card was not approved')}</span>`;
            }
          } catch (err) {
            status.innerHTML = `<span class="error-text">${esc(err.network ? 'The card terminal needs a connection. Take cash, or try again.' : err.message)}</span>`;
          } finally { e.target.disabled = false; cardIntent = null; }
        });
        el.querySelector('[data-add]').addEventListener('click', () => {
          if (cardWaiting()) return toast('Send the card payment to the terminal', 'error');
          if (momoWaiting()) return toast('Send the payment request to the customer\'s phone', 'error');
          const t = current();
          if (!(t.amount_cents > 0)) return toast('Enter an amount', 'error');
          if (t.amount_cents >= remaining()) return toast('That covers the full amount: use Complete sale', '');
          tenders.push(t);
          el.querySelector('[data-ref]').value = '';
          draw();
        });
        el.querySelector('[data-complete]').addEventListener('click', async (e) => {
          const t = current();
          if (momoWaiting() && t.amount_cents > 0) return toast('Send the payment request to the customer\'s phone', 'error');
          if (cardWaiting() && t.amount_cents > 0 && remaining() > 0) return toast('Send the card payment to the terminal', 'error');
          const all = t.amount_cents > 0 ? [...tenders, t] : [...tenders];
          const settled = settlePayments(b.total_cents, all);
          if (settled.balance_cents > 0) return toast(`Still due: ${money(settled.balance_cents)}`, 'error');
          if (settled.overpaid_non_cash) return toast('Card and mobile money cannot be more than the amount due', 'error');
          e.target.disabled = true;
          try {
            const sale = await submitSale(b, all, partLines);
            close();
            showReceipt(sale);
          } catch (err) {
            e.target.disabled = false;
            if (err.message !== 'Approval cancelled') errorToast(err);
          }
        });
        draw();
        amount.select();
      },
    });
  }

  async function submitSale(b, payments, partLines = null) {
    const payload = {
      idempotency_key: newKey(),
      register_id: register.id,
      lines: (partLines || basket.lines).map((l) => ({ product_id: l.product_id, qty: l.qty, discount_pct: l.discount_pct || 0,
        modifier_ids: l.modifier_ids || [] })),
      basket_discount_pct: basket.basket_discount_pct || 0,
      payments,
      customer_email: basket.customer_email || undefined,
      customer_id: basket.customer?.id,
      table_order_id: basket.table?.order_id,
      // The table is closed by the payment that leaves nothing in the basket.
      close_table_order: !partLines || partLines.reduce((s2, l) => s2 + l.qty, 0) === basket.lines.reduce((s2, l) => s2 + l.qty, 0),
      // Points are used on the whole basket, not on one person's share.
      redeem_points: partLines ? 0 : basket.redeem_points || 0,
      sold_at: new Date().toISOString(),
    };
    let sale;
    try {
      // F3: a checkout never hangs: after SALE_TIMEOUT_MS the sale is kept on the device instead.
      sale = await withApproval((pin) => api('/sales', { method: 'POST', body: { ...payload, approval_pin: pin }, timeoutMs: SALE_TIMEOUT_MS }), 'this discount');
    } catch (err) {
      // F3: no connection, no answer, or the server busy or failing: keep the sale on this device.
      if (!queueAfterOnlineFailure({ network: err.network, status: err.status, retryAfter: err.retryAfter })) throw err;
      // US-903: cards offline only within the business's limit; they are charged when back online.
      // A card the terminal already approved (an intent) is not an offline card: the sync links that payment.
      const cardCents = payments.filter((p) => p.method === 'card' && !p.intent_id).reduce((t2, p) => t2 + p.amount_cents, 0);
      const limit = state.me.tenant.offline_card_limit_cents || 0;
      if (cardCents && !limit) throw new Error('Card payments need a connection. Take cash, or try again when back online.');
      if (cardCents > limit) throw new Error(`Offline, cards are accepted up to ${money(limit)} per sale. Take the rest in cash.`);
      if (payments.some((p) => p.method === 'mobile_money' && !p.reference)) {
        throw new Error('Mobile money needs a connection. Take cash, or type the reference of a payment already made.');
      }
      payload.payments = payments.map((p) => (p.method === 'card' && !p.intent_id ? { ...p, offline_card: true } : p));
      // Points are checked against the live balance, so they need a connection.
      if (payload.redeem_points) throw new Error('Using points needs a connection. Tap "Don\'t use points" to sell offline.');
      // TE-06: record the price each line was sold at. If the price changes
      // before the sale syncs, the server keeps what the customer paid.
      const priced = pricedLines(partLines || basket.lines);
      payload.lines = payload.lines.map((l, i) => ({ ...l, unit_price_cents: priced[i]?.unit_price_cents }));
      // US-901: no connection. Keep the sale on this device and sync it later;
      // the receipt shows only once it is safely stored.
      await enqueueSale(payload);
      const settled = settlePayments(b.total_cents, payments);
      sale = {
        ...b, kind: 'sale', receipt_no: `OFFLINE-${payload.idempotency_key.slice(0, 6).toUpperCase()}`,
        sold_at: payload.sold_at, register_name: register.name, cashier_name: state.me.user.name,
        payments: settled.payments, offline_pending: true,
        customer_name: basket.customer?.name, loyalty_discount_cents: 0,
      };
      toast(err.network && !err.timedOut ? 'Offline: sale saved and will sync automatically' : 'The server is not answering: sale saved on this device and will sync automatically', '');
    }
    // Keep the tiles' stock counts roughly current until the catalog reloads.
    for (const l of payload.lines) {
      const p = byId.get(l.product_id);
      if (p && p.stock_qty != null) p.stock_qty -= l.qty;
    }
    setSnapshot(catalogKey, products).catch(() => {});
    if (partLines) {
      // Take what was paid for out of the basket; the rest waits for the next person.
      for (const paid of partLines) {
        const l = basket.lines.find((x) => x.product_id === paid.product_id && x.discount_pct === paid.discount_pct
          && (x.modifier_ids || []).join() === (paid.modifier_ids || []).join() && x.qty >= paid.qty);
        if (l) l.qty -= paid.qty;
      }
      basket.lines = basket.lines.filter((l) => l.qty > 0);
      if (basket.lines.length) {
        sale.split_remaining = true;
        basket.redeem_points = 0;
      } else basket = emptyBasket();
    } else basket = emptyBasket();
    drawBasket();
    drawTiles();
    return sale;
  }

  function showReceipt(sale) {
    const change = (sale.payments || []).reduce((s, p) => s + (p.change_cents || 0), 0);
    // US-1005: cash sales open the drawer; receipts print by themselves when chosen on this device.
    const cash = (sale.payments || []).some((p) => p.method === 'cash');
    const prefs = hardware.prefs();
    hardware.showCustomer([change ? `CHANGE ${money(change)}` : 'Thank you!', `TOTAL ${money(sale.total_cents)}`]);
    if (prefs.auto_print) printReceipt(sale, { openDrawer: cash && prefs.drawer_on_cash });
    else if (cash && prefs.drawer_on_cash) hardware.openDrawer();
    modal({
      title: change ? `Change due: ${money(change)}` : 'Sale complete',
      body: receiptHtml(sale),
      foot: `<button class="btn" data-print>Print receipt</button>${receiptSendButtons(sale)}<button class="btn primary lg" data-close>${sale.split_remaining ? 'Next person' : 'New sale'}</button>`,
      onOpen: (el) => {
        el.querySelector('[data-print]').addEventListener('click', () => printReceipt(sale));
        wireReceiptSend(el, sale, { api, download });
      },
    }).done.then(() => {
      // Split by item: go straight on to the next person's items.
      if (sale.split_remaining && basket.lines.length) splitByItem();
      else qInput.focus();
    });
  }

  // Keep the search box focused for barcode scanners.
  const onKey = (e) => {
    if (document.querySelector('.modal-backdrop')) return;
    if (e.target.matches('input, textarea, select')) return;
    if (/^[\w-]$/.test(e.key)) qInput.focus();
  };
  document.addEventListener('keydown', onKey);
  cleanup.push(() => document.removeEventListener('keydown', onKey));

  drawChips();
  drawTiles();
  drawShiftGate();
  drawBasket();
  qInput.focus();
}

function cashSuggestions(total) {
  const notes = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000];
  return [...new Set(notes.map((n) => Math.ceil(total / n) * n))].sort((a, b) => a - b);
}

function chooseRegister(root, allowCancel = false) {
  const regs = state.me.registers;
  if (!regs.length) {
    root.innerHTML = `<div class="page"><div class="card empty">No registers are set up yet.
      ${can('settings.manage') ? '<a href="#/settings">Add one in Settings.</a>' : 'Ask a manager to add one.'}</div></div>`;
    return;
  }
  root.innerHTML = `<div class="page"><div class="card" style="max-width:560px;margin:2rem auto">
    <h1>Which register is this device?</h1>
    <p class="muted">This is remembered on this device.</p>
    <div class="choice-list">${regs.map((r) => `<button class="btn" data-r="${r.id}"><span><b>${esc(r.name)}</b><br>
      <span class="muted small">${esc(storeName(r.store_id))}</span></span></button>`).join('')}</div>
    ${allowCancel ? '<p><a href="#/pos" data-cancel>Cancel</a></p>' : ''}
  </div></div>`;
  root.querySelectorAll('[data-r]').forEach((b) => b.addEventListener('click', () => {
    setRegister(b.dataset.r);
    location.reload();
  }));
  root.querySelector('[data-cancel]')?.addEventListener('click', (e) => { e.preventDefault(); location.reload(); });
}
