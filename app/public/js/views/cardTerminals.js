// US-502: Settings → Card terminals. Pair a gateway card reader with a
// register; that register then takes cards only through the terminal.
import { api } from '../api.js';
import { state } from '../state.js';
import { esc, toast, errorToast, fmtDate, confirmDialog } from '../ui.js';

export async function cardTerminalsTab(el) {
  const terminals = await api('/card-payments/terminals');
  const registers = state.me.registers || [];
  const free = registers.filter((r) => !terminals.some((t) => t.register_id === r.id));
  const storeName = (id) => state.me.stores.find((s) => s.id === id)?.name || '';
  el.innerHTML = `
    <section class="card stack" style="max-width:820px">
      <h2>Card terminals</h2>
      <p class="muted">Card payments go through the payment gateway (Stripe Terminal). Pair a terminal with a register; that register then
        sends card payments to the terminal, and a sale is only made once the gateway approves the card. Card numbers never reach TillCloud:
        only the card brand, the last four digits and the gateway's reference are kept.</p>
      ${terminals.length ? `<div class="table-wrap"><table><thead><tr><th>Terminal</th><th>Register</th><th>Store</th><th>Gateway id</th><th>Paired</th><th></th></tr></thead><tbody>
        ${terminals.map((t) => `<tr><td>${esc(t.label)}<div class="muted small">${esc(t.device_type)}</div></td><td>${esc(t.register_name)}</td><td>${esc(t.store_name)}</td>
          <td class="small"><code>${esc(t.terminal_ref)}</code></td><td>${fmtDate(t.created_at)}</td>
          <td><button class="btn ghost sm" data-rm="${t.id}">Remove</button></td></tr>`).join('')}</tbody></table></div>`
        : '<div class="empty">No terminals yet. Registers without one record card payments taken on a standalone machine.</div>'}
    </section>
    ${free.length ? `<section class="card stack" style="max-width:820px;margin-top:1rem">
      <h3>Pair a terminal</h3>
      <p class="muted small">On the terminal, open Settings → Generate pairing code; it shows three words, like <code>sepia-cerulean-aqua</code>.</p>
      <form class="stack" data-pair>
        <div class="form-grid">
          <label class="field"><span>Register</span><select name="register_id">${free.map((r) => `<option value="${r.id}">${esc(r.name)} · ${esc(storeName(r.store_id))}</option>`).join('')}</select></label>
          <label class="field"><span>Pairing code</span><input name="registration_code" required placeholder="word-word-word" autocomplete="off"></label>
        </div>
        <label class="field"><span>Label (optional)</span><input name="label" maxlength="60" placeholder="Front counter terminal"></label>
        <button class="btn primary" style="align-self:flex-start">Pair terminal</button>
      </form></section>` : ''}`;
  el.querySelector('[data-pair]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/card-payments/terminals', { method: 'POST', body: { register_id: f.register_id.value, registration_code: f.registration_code.value, label: f.label.value } });
      toast('Terminal paired', 'ok');
      cardTerminalsTab(el);
    } catch (err) { errorToast(err); }
  });
  el.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', async () => {
    if (!await confirmDialog('Remove terminal', 'The register will record card payments taken on a standalone machine instead.', { confirmText: 'Remove', danger: true })) return;
    try { await api(`/card-payments/terminals/${b.dataset.rm}`, { method: 'DELETE' }); cardTerminalsTab(el); } catch (err) { errorToast(err); }
  }));
}
