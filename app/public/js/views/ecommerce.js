// US-1004: Settings → Online store. Connect a shop, see the sync log and
// online orders, sync now; and a simulated shop admin to try changes online.
import { api } from '../api.js';
import { state } from '../state.js';
import { esc, money, toast, errorToast, fmtDateTime, modal, confirmDialog, toCents, fromCents } from '../ui.js';

const KIND = { pushed: ['Sent online', ''], pulled: ['From online', 'ok'], listed: ['Listed', ''], imported: ['Imported', 'ok'],
  stock_overwritten: ['Stock corrected', 'warn'], conflict: ['Conflict: POS wins', 'warn'], order: ['Order', 'ok'], error: ['Problem', 'danger'] };

export async function ecommerceTab(el) {
  const d = await api('/ecommerce');
  if (!d.connection) {
    el.innerHTML = `<section class="card stack" style="max-width:640px"><h2>Online store</h2>
      <p class="muted">Keep your online shop and the tills in step. Products and prices sync both ways; if the same product was changed in both places,
        the POS version wins. Stock always follows the POS: online orders come off the chosen store's stock, and the shop is updated to match.</p>
      <form data-f class="stack">
        <label class="field"><span>Shopify address</span><input name="shop_domain" placeholder="my-shop.myshopify.com" required></label>
        <label class="field"><span>Sell online from the stock of</span><select name="store_id">${state.me.stores.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
        <p class="error" data-err></p><div class="row end"><button class="btn primary">Connect and sync</button></div></form>
      <p class="muted small">The connection is simulated: the shop lives inside TillCloud, and you can edit it and place orders from this page.</p></section>`;
    el.querySelector('[data-f]').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api('/ecommerce/connect', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
        modal({ title: 'Connected', body: `<p>Paste this into the shop's order webhook settings. The secret is shown once.</p>
          <p><b>URL</b><br><code>${esc(r.webhook_url)}</code></p><p><b>Secret</b><br><code>${esc(r.webhook_secret)}</code></p>
          <p class="muted small">First sync: ${r.first_sync.listed} listed online, ${r.first_sync.imported} imported, ${r.first_sync.pushed} matched.</p>` });
        ecommerceTab(el);
      } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
    });
    return;
  }
  const c = d.connection;
  const sum = c.last_sync_summary || {};
  el.innerHTML = `
    <div class="grid-2">
      <section class="card stack"><h2>Online store</h2>
        <p><b>${esc(c.shop_domain)}</b> (Shopify) selling from <b>${esc(c.store_name)}</b><br>
          <span class="muted small">${d.linked} products linked · last sync ${fmtDateTime(c.last_sync_at) || 'never'}
          ${c.last_sync_at ? `: ${sum.pushed || 0} sent, ${sum.pulled || 0} received, ${sum.imported || 0} imported, ${sum.stock_overwritten || 0} stock corrections, ${sum.conflicts || 0} conflicts` : ''}</span></p>
        <p class="muted small">Order webhook: <code>${esc(c.webhook_url)}</code></p>
        <div class="row"><button class="btn primary" data-sync>Sync now</button><button class="btn" data-sim>Open simulated shop</button><button class="btn danger" data-off>Disconnect</button></div>
      </section>
      <section class="card"><h2>Online orders</h2>${d.orders.length ? `<div class="table-wrap"><table><thead><tr><th>Order</th><th>Items</th><th class="num">Total</th><th>Received</th></tr></thead>
        <tbody>${d.orders.map((o) => `<tr><td>${esc(o.order_number)}</td><td class="small">${o.lines.map((l) => `${l.quantity} × ${esc(l.title)}`).join(', ')}
          ${o.unmatched.length ? ` <span class="badge warn">${o.unmatched.length} not matched</span>` : ''}</td>
          <td class="num">${money(o.total_cents)}</td><td class="nowrap">${fmtDateTime(o.received_at)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No online orders yet.</div>'}</section>
    </div>
    <section class="card" style="margin-top:1rem"><h2>Sync log</h2>${d.log.length ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>What</th><th>Details</th></tr></thead>
      <tbody>${d.log.map((l) => `<tr><td class="nowrap">${fmtDateTime(l.created_at)}</td><td><span class="badge ${KIND[l.kind]?.[1] || ''}">${KIND[l.kind]?.[0] || esc(l.kind)}</span></td>
        <td class="small">${esc(l.message)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">Nothing yet.</div>'}</section>`;
  el.querySelector('[data-sync]').addEventListener('click', async () => {
    try { const r = await api('/ecommerce/sync', { method: 'POST' }); toast(`Synced: ${r.pushed + r.listed} sent, ${r.pulled + r.imported} received`, 'ok'); ecommerceTab(el); } catch (err) { errorToast(err); }
  });
  el.querySelector('[data-off]').addEventListener('click', async () => {
    if (!(await confirmDialog('Disconnect online store', 'Stop syncing? Products stay where they are in both places.', { confirmText: 'Disconnect', danger: true }))) return;
    await api('/ecommerce/disconnect', { method: 'POST' }).catch(errorToast);
    ecommerceTab(el);
  });
  el.querySelector('[data-sim]').addEventListener('click', () => simulator(() => ecommerceTab(el)));
}

async function simulator(after) {
  const { el, done } = modal({ title: 'Simulated shop admin', wide: true, body: '<div data-s class="empty">Loading…</div>' });
  done.then(after);
  const draw = async () => {
    const items = await api('/ecommerce/simulator');
    el.querySelector('[data-s]').outerHTML = `<div data-s><p class="muted small">This is the shop's side. Edit a product or place an order as a customer would,
      then see what TillCloud does with it.</p><div class="table-wrap"><table><thead><tr><th>Title</th><th>SKU</th><th class="num">Price</th><th class="num">Inventory</th><th></th></tr></thead>
      <tbody>${items.map((p) => `<tr data-id="${esc(p.id)}"><td><input value="${esc(p.title)}" data-k="title"></td><td>${esc(p.sku)}</td>
        <td class="num"><input value="${fromCents(p.price_cents)}" data-k="price" style="width:6rem" inputmode="decimal"></td>
        <td class="num"><input type="number" value="${p.inventory}" data-k="inventory" style="width:5rem"></td>
        <td class="row nowrap"><button class="btn sm" data-save>Save</button><button class="btn sm primary" data-order="${esc(p.sku)}">Order 1</button></td></tr>`).join('')}</tbody></table></div></div>`;
  };
  el.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-id]');
    try {
      if (e.target.closest('[data-save]')) {
        const v = (k) => row.querySelector(`[data-k=${k}]`).value;
        await api('/ecommerce/simulator/products', { method: 'PUT', body: { id: row.dataset.id, title: v('title'), price_cents: toCents(v('price')), inventory: Number(v('inventory')) } });
        toast('Saved in the shop. Sync to see what the POS does.', 'ok');
      } else if (e.target.closest('[data-order]')) {
        const r = await api('/ecommerce/simulator/orders', { method: 'POST', body: { lines: [{ sku: e.target.dataset.order, qty: 1 }] } });
        toast(`Order ${r.order.name} received and taken off POS stock`, 'ok');
        await draw();
      }
    } catch (err) { errorToast(err); }
  });
  await draw();
}
