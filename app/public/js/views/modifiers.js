// US-305: modifier groups for menus (milk choice, extra shot, no sugar…).
import { api } from '../api.js';
import { esc, money, fromCents, modal, toast, errorToast, confirmDialog } from '../ui.js';

export async function render(root) {
  const [groups, products] = await Promise.all([api('/modifiers'), api('/products')]);
  const productName = (p) => (p.variant_name ? `${p.name} (${p.variant_name})` : p.name);
  const byId = new Map(products.map((p) => [p.id, p]));

  root.innerHTML = `
    <p><a href="#/products">← Products</a></p>
    <div class="row between"><h1>Modifiers</h1><button class="btn primary" data-new>New modifier group</button></div>
    <p class="muted">Options a customer can choose when ordering, like milk type or extra toppings. Each option can add to
      (or take off) the price. A group can be required (the till won't add the item until one is picked) and can be used
      on as many products as you like.</p>
    ${groups.length ? `<div class="grid-2">${groups.map((g) => `<div class="card stack">
      <div class="row between"><h2>${esc(g.name)}</h2><button class="btn sm" data-edit="${g.id}">Edit</button></div>
      <div class="small muted">${g.required ? 'Required' : 'Optional'} · ${g.multiple ? 'choose any' : 'choose one'}</div>
      <div class="row">${g.options.map((o) => `<span class="badge">${esc(o.name)}${o.price_cents ? ` ${o.price_cents > 0 ? '+' : ''}${money(o.price_cents)}` : ''}</span>`).join('')}</div>
      <div class="small">${g.product_ids.length ? `On ${g.product_ids.length} product${g.product_ids.length === 1 ? '' : 's'}:
        <span class="muted">${g.product_ids.slice(0, 6).map((id) => esc(byId.get(id) ? productName(byId.get(id)) : '')).join(', ')}${g.product_ids.length > 6 ? '…' : ''}</span>`
        : '<span class="muted">Not on any product yet</span>'}</div></div>`).join('')}</div>`
      : '<div class="card empty">No modifier groups yet.</div>'}`;

  root.querySelector('[data-new]').addEventListener('click', () => edit(null));
  root.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => edit(groups.find((g) => g.id === b.dataset.edit))));

  function edit(g) {
    const options = g ? g.options.map((o) => ({ ...o, price: o.price_cents ? fromCents(o.price_cents) : '' })) : [{ name: '', price: '' }];
    const chosen = new Set(g?.product_ids || []);
    const sellable = products.filter((p) => p.active || chosen.has(p.id));
    const cats = [...new Set(sellable.map((p) => p.category_name || 'No category'))];
    modal({
      title: g ? `Edit ${g.name}` : 'New modifier group',
      wide: true,
      body: `<form class="stack" data-f>
        <label class="field"><span>Name</span><input name="name" required maxlength="60" value="${esc(g?.name || '')}" placeholder="e.g. Milk"></label>
        <div class="row"><label class="checkbox"><input type="checkbox" name="required" ${g?.required ? 'checked' : ''}> Required</label>
          <label class="checkbox"><input type="checkbox" name="multiple" ${g?.multiple ? 'checked' : ''}> Customer can choose more than one</label></div>
        <div><b>Options</b> <span class="muted small">price change, e.g. 3.00, or -1.00 for less; leave empty for no change</span></div>
        <div class="stack" data-options></div>
        <div><button type="button" class="btn sm" data-add-opt>Add option</button></div>
        <div class="row between"><b>Products</b><input type="search" data-pq placeholder="Filter products" style="max-width:16rem"></div>
        <div class="mod-products" data-products></div>
        <p class="error-text" data-err></p></form>`,
      foot: `${g ? '<button class="btn danger" data-delete>Delete</button><span class="grow"></span>' : ''}
        <button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button>`,
      onOpen: (el, close) => {
        const f = el.querySelector('[data-f]');
        let pq = '';
        const drawOptions = () => {
          el.querySelector('[data-options]').innerHTML = options.map((o, i) => `<div class="row">
            <input class="grow" data-o-name="${i}" value="${esc(o.name)}" placeholder="Option name" maxlength="60" aria-label="Option name">
            <input data-o-price="${i}" value="${esc(o.price)}" inputmode="decimal" placeholder="0.00" style="width:7rem;text-align:right" aria-label="Price change">
            <button type="button" class="btn sm ghost" data-o-rm="${i}" aria-label="Remove option">✕</button></div>`).join('');
        };
        const drawProducts = () => {
          el.querySelector('[data-products]').innerHTML = cats.map((cat) => {
            const list = sellable.filter((p) => (p.category_name || 'No category') === cat
              && (!pq || productName(p).toLowerCase().includes(pq)));
            if (!list.length) return '';
            return `<div class="stack small"><label class="checkbox"><input type="checkbox" data-cat="${esc(cat)}"
                ${list.every((p) => chosen.has(p.id)) ? 'checked' : ''}><b>${esc(cat)}</b></label>
              ${list.map((p) => `<label class="checkbox" style="margin-left:1.25rem"><input type="checkbox" data-pid="${p.id}" ${chosen.has(p.id) ? 'checked' : ''}>
                ${esc(productName(p))}</label>`).join('')}</div>`;
          }).join('') || '<div class="muted small">No products match.</div>';
        };
        el.querySelector('[data-options]').addEventListener('input', (e) => {
          const n = e.target.dataset.oName;
          const pr = e.target.dataset.oPrice;
          if (n != null) options[n].name = e.target.value;
          if (pr != null) options[pr].price = e.target.value;
        });
        el.querySelector('[data-options]').addEventListener('click', (e) => {
          const rm = e.target.closest('[data-o-rm]');
          if (rm) { options.splice(Number(rm.dataset.oRm), 1); drawOptions(); }
        });
        el.querySelector('[data-add-opt]').addEventListener('click', () => { options.push({ name: '', price: '' }); drawOptions(); });
        el.querySelector('[data-pq]').addEventListener('input', (e) => { pq = e.target.value.trim().toLowerCase(); drawProducts(); });
        el.querySelector('[data-products]').addEventListener('change', (e) => {
          if (e.target.dataset.pid) {
            if (e.target.checked) chosen.add(e.target.dataset.pid); else chosen.delete(e.target.dataset.pid);
          } else if (e.target.dataset.cat != null) {
            sellable.filter((p) => (p.category_name || 'No category') === e.target.dataset.cat
              && (!pq || productName(p).toLowerCase().includes(pq)))
              .forEach((p) => (e.target.checked ? chosen.add(p.id) : chosen.delete(p.id)));
          }
          drawProducts();
        });
        el.querySelector('[data-save]').addEventListener('click', async () => {
          if (!f.reportValidity()) return;
          try {
            await api(g ? `/modifiers/${g.id}` : '/modifiers', { method: g ? 'PUT' : 'POST', body: {
              name: f.name.value, required: f.required.checked, multiple: f.multiple.checked,
              options: options.filter((o) => o.name.trim()).map((o) => ({ id: o.id, name: o.name, price: o.price })),
              product_ids: [...chosen] } });
            close();
            toast('Modifier group saved', 'ok');
            render(root).catch(errorToast);
          } catch (err) { el.querySelector('[data-err]').textContent = err.message; }
        });
        el.querySelector('[data-delete]')?.addEventListener('click', async () => {
          if (!(await confirmDialog(`Delete ${g.name}?`, 'It is removed from every product. Past sales keep the options they were sold with.',
            { confirmText: 'Delete', danger: true }))) return;
          try {
            await api(`/modifiers/${g.id}`, { method: 'DELETE' });
            close();
            render(root).catch(errorToast);
          } catch (err) { errorToast(err); }
        });
        drawOptions();
        drawProducts();
      },
    });
  }
}
