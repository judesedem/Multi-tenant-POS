// US-1005: talks to the TillCloud hardware helper running on this computer
// (http://127.0.0.1:9101). The helper finds supported printers, cash drawers
// and customer displays by itself; this module uses whatever it found, so
// nothing needs setting up. Without a helper, receipts use the print dialog.
import { HELPER_PORT } from '/shared/hardware.js';
import { tenantKey } from './state.js';
import { api } from './api.js';

const base = `http://127.0.0.1:${HELPER_PORT}`;
let cached = null;
let checkedAt = 0;

async function call(path, body) {
  const res = await fetch(`${base}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(body ? 15000 : 1500),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The hardware helper answered ${res.status}`);
  return data;
}

const defaults = { printer: null, auto_print: false, drawer_on_cash: true, customer_display: true };

export const hardware = {
  prefs() {
    try { return { ...defaults, ...JSON.parse(localStorage.getItem(tenantKey('hardware')) || '{}') }; } catch { return { ...defaults }; }
  },
  setPrefs(p) { localStorage.setItem(tenantKey('hardware'), JSON.stringify({ ...this.prefs(), ...p })); },

  /** The helper's status and devices, or null when no helper is running. Cached for 30 s. */
  async status(force = false) {
    if (!force && Date.now() - checkedAt < 30_000) return cached;
    // No helper on this computer: don't probe again for 10 minutes (each failed probe shows as a browser console error).
    const absentUntil = Number(sessionStorage.getItem('hardware.absent-until') || 0);
    if (!force && Date.now() < absentUntil) return null;
    try {
      cached = await call('/status');
      sessionStorage.removeItem('hardware.absent-until');
    } catch {
      cached = null;
      sessionStorage.setItem('hardware.absent-until', String(Date.now() + 600_000));
    }
    checkedAt = Date.now();
    return cached;
  },

  /** The printer to use: the one chosen on this device, else the first supported one found. */
  printer(status) {
    const printers = (status?.devices || []).filter((d) => d.kind === 'printer');
    return printers.find((d) => d.id === this.prefs().printer) || printers.find((d) => d.supported) || printers[0] || null;
  },
  display(status) { return (status?.devices || []).find((d) => d.kind === 'display') || null; },

  async printReceipt(doc, { openDrawer = false } = {}) {
    const s = await this.status();
    const p = this.printer(s);
    if (!p) return false;
    try {
      await call('/print', { printer: p.id, doc, open_drawer: openDrawer });
      return true;
    } catch (err) {
      console.warn('[hardware] print failed, using the print dialog', err);
      return false;
    }
  },
  async testPrint(info) {
    const p = this.printer(await this.status(true));
    if (!p) throw new Error('No receipt printer found. Connect one and start the TillCloud hardware helper.');
    return call('/test-print', { printer: p.id, info });
  },
  async openDrawer() {
    const p = this.printer(await this.status());
    if (!p) return false;
    await call('/drawer', { printer: p.id }).catch((err) => console.warn('[hardware] drawer', err));
    return true;
  },

  /** Two short lines for the customer display (pole display and/or second screen). */
  showCustomer: (() => {
    let timer = null;
    let last = '';
    return (lines) => {
      if (!cached || !hardware.prefs().customer_display) return;
      const key = JSON.stringify(lines);
      if (key === last) return;
      last = key;
      clearTimeout(timer);
      timer = setTimeout(() => call('/display', { lines }).catch(() => {}), 150);
    };
  })(),

  async rescan(opts = {}) {
    const r = await call('/rescan', opts);
    checkedAt = 0;
    return r;
  },

  /** Tells the server what this register has connected, for support. */
  async report(registerId) {
    const s = await this.status(true);
    if (!registerId) return s;
    await api(`/registers/${registerId}/hardware`, { method: 'POST', body: {
      helper_version: s?.version || null,
      devices: (s?.devices || []).map(({ id, kind, name, model, connection, supported }) => ({ id, kind, name, model, connection, supported })),
    } }).catch(() => {});
    return s;
  },
};
