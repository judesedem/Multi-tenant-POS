// US-1005: Settings → Hardware. Shows what the local hardware helper found on
// this computer, with a test print, drawer and display check, this device's
// preferences, and the supported hardware list.
import { api } from '../api.js';
import { hardware } from '../hardware.js';
import { state, currentRegister } from '../state.js';
import { esc, toast, errorToast } from '../ui.js';

const KIND = { printer: 'Receipt printer', drawer: 'Cash drawer', display: 'Customer display', scanner: 'Barcode scanner' };

export async function hardwareTab(el) {
  el.innerHTML = '<div class="card">Looking for the hardware helper…</div>';
  const reg = currentRegister();
  const [s, list] = await Promise.all([hardware.report(reg?.id), api('/public/hardware')]);
  const prefs = hardware.prefs();
  const printers = (s?.devices || []).filter((d) => d.kind === 'printer');
  const chosen = hardware.printer(s);
  el.innerHTML = `
    <section class="card stack" style="max-width:820px">
      <h2>Hardware on this computer</h2>
      ${s ? `<p><span class="badge ok">Hardware helper v${esc(s.version)} running</span>
          ${reg ? `<span class="muted small">Register: ${esc(reg.name)}</span>` : ''}</p>
        ${s.devices.length ? `<div class="table-wrap"><table><thead><tr><th>Device</th><th>Model</th><th>Connection</th><th></th></tr></thead><tbody>
          ${s.devices.map((d) => `<tr><td>${esc(KIND[d.kind] || d.kind)}<div class="muted small">${esc(d.name)}</div></td><td>${esc(d.model)}</td><td>${esc(d.connection)}</td>
            <td>${d.supported ? '<span class="badge ok">Supported</span>' : '<span class="badge warn">Not on the supported list</span>'}</td></tr>`).join('')}
          ${printers.length ? `<tr><td>Cash drawer</td><td>Connected to the receipt printer's drawer port</td><td>Through the printer</td><td></td></tr>` : ''}
        </tbody></table></div>`
        : '<div class="empty">The helper is running but found no devices. Plug in a printer, or find network printers.</div>'}
        <div class="row" style="flex-wrap:wrap">
          <button class="btn primary" data-test ${printers.length ? '' : 'disabled'}>Test print</button>
          <button class="btn" data-drawer ${printers.length ? '' : 'disabled'}>Open cash drawer</button>
          <button class="btn" data-display>Test customer display</button>
          <button class="btn" data-scan>Find network printers</button>
        </div>
        <p class="muted small">Customer-facing screen: open <a href="${esc(s.display_url)}" target="_blank" rel="noopener">${esc(s.display_url)}</a> in a browser on the second monitor or tablet.
          Barcode scanners in keyboard mode need nothing: scan into the till's search box.</p>`
      : `<p><span class="badge warn">No hardware helper on this computer</span></p>
        <p>Receipts print through the browser's print dialog. To print straight to a receipt printer, open the cash drawer and drive a customer display,
          run the TillCloud hardware helper on this computer. It finds supported devices by itself.</p>
        <ol class="small">
          <li>Install Node.js 18 or later (nodejs.org).</li>
          <li><a href="${esc(list.helper.download)}" download>Download the hardware helper</a>.</li>
          <li>Run <code>node tillcloud-helper.mjs</code> (add it to the computer's start-up programs), then reopen this page.</li>
        </ol>`}
    </section>
    <section class="card stack" style="max-width:820px;margin-top:1rem">
      <h3>This device</h3>
      <form class="stack" data-prefs>
        ${printers.length > 1 ? `<label class="field"><span>Receipt printer</span><select name="printer">
          <option value="">Automatic (${esc(chosen?.model || 'first found')})</option>
          ${printers.map((p) => `<option value="${esc(p.id)}" ${prefs.printer === p.id ? 'selected' : ''}>${esc(p.name)}: ${esc(p.model)}</option>`).join('')}</select></label>` : ''}
        <label class="checkbox"><input type="checkbox" name="auto_print" ${prefs.auto_print ? 'checked' : ''}> Print a receipt after every sale</label>
        <label class="checkbox"><input type="checkbox" name="drawer_on_cash" ${prefs.drawer_on_cash ? 'checked' : ''}> Open the cash drawer for cash sales</label>
        <label class="checkbox"><input type="checkbox" name="customer_display" ${prefs.customer_display ? 'checked' : ''}> Show the basket on the customer display</label>
      </form>
    </section>
    <section class="card stack" style="max-width:820px;margin-top:1rem">
      <h3>Supported hardware</h3>
      <div class="table-wrap"><table><thead><tr><th>Type</th><th>Models</th><th>Connection</th><th>Protocol</th></tr></thead><tbody>
        ${list.supported.map((h) => `<tr><td>${esc(KIND[h.kind])}</td><td>${esc(h.name)}${h.paper_mm ? `<div class="muted small">${h.paper_mm} mm paper, ${h.columns} characters a line</div>` : ''}</td>
          <td>${esc(h.connections.join(', '))}</td><td class="small">${esc(h.protocol)}</td></tr>`).join('')}
      </tbody></table></div>
    </section>`;

  const run = (sel, fn) => el.querySelector(sel)?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await fn(); } catch (err) { errorToast(err); } finally { e.target.disabled = false; }
  });
  run('[data-test]', async () => {
    const r = await hardware.testPrint({ business: state.me.tenant.name, register: reg?.name });
    toast(`Test page sent to ${r.model}`, 'ok');
  });
  run('[data-drawer]', async () => { await hardware.openDrawer(); toast('Drawer opened', 'ok'); });
  run('[data-display]', async () => {
    if (!s) throw new Error('Start the hardware helper first');
    hardware.showCustomer(['Hello from TillCloud', `TOTAL ${new Date().toLocaleTimeString()}`]);
    toast('Sent to the customer display', 'ok');
  });
  run('[data-scan]', async () => {
    if (!s) throw new Error('Start the hardware helper first');
    toast('Looking for network printers…', '');
    await hardware.rescan({ network: true });
    hardwareTab(el);
  });
  el.querySelector('[data-prefs]').addEventListener('change', (e) => {
    const f = e.currentTarget;
    hardware.setPrefs({ printer: f.printer?.value || null, auto_print: f.auto_print.checked, drawer_on_cash: f.drawer_on_cash.checked, customer_display: f.customer_display.checked });
    toast('Saved on this device', 'ok');
  });
}
