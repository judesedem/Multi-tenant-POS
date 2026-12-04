// US-305: the "choose options" dialog, used at the till and for table orders.
import { applyModifiers } from '/shared/calc.js';
import { esc, money, modal } from './ui.js';

/** Resolves to the chosen modifier ids, or null if cancelled. */
export function pickModifiers(p, { preset = [], basePrice = p.price_cents, extra = '' } = {}) {
  const selected = new Set(preset);
  let result = null;
  return modal({
    title: p.variant_name ? `${p.name} (${p.variant_name})` : p.name,
    body: `<div class="stack" data-mods>${p.modifier_groups.map((g) => `
      <fieldset class="mod-group"><legend><b>${esc(g.name)}</b>
        <span class="muted small">${g.required ? 'required' : 'optional'}${g.multiple ? ', choose any' : ', choose one'}</span></legend>
        <div class="mod-options">${g.options.map((o) => `<label class="mod-option">
          <input type="${g.multiple ? 'checkbox' : 'radio'}" name="g-${g.id}" value="${o.id}" ${selected.has(o.id) ? 'checked' : ''}>
          <span>${esc(o.name)}</span>${o.price_cents ? `<span class="muted small">${o.price_cents > 0 ? '+' : ''}${money(o.price_cents)}</span>` : ''}
        </label>`).join('')}
        ${!g.required && !g.multiple ? `<label class="mod-option"><input type="radio" name="g-${g.id}" value="" ${g.options.some((o) => selected.has(o.id)) ? '' : 'checked'}><span class="muted">None</span></label>` : ''}
        </div></fieldset>`).join('')}
      ${extra}
      <p class="error-text" data-err></p></div>`,
    foot: `<button class="btn" data-close>Cancel</button><button class="btn primary lg" data-ok>${preset.length ? 'Update' : 'Add'} · <span data-price></span></button>`,
    onOpen: (el, close) => {
      const ids = () => [...el.querySelectorAll('[data-mods] input:checked')].map((i) => i.value).filter(Boolean);
      const showPrice = () => {
        const r = applyModifiers(p, ids());
        el.querySelector('[data-price]').textContent = money(basePrice + (r.extra_cents || 0));
      };
      el.querySelector('[data-mods]').addEventListener('change', showPrice);
      showPrice();
      el.querySelector('[data-ok]').addEventListener('click', () => {
        const chosen = ids();
        const r = applyModifiers(p, chosen);
        if (r.error) { el.querySelector('[data-err]').textContent = r.error; return; }
        result = { ids: chosen, el };
        close();
      });
    },
  }).done.then(() => result);
}
