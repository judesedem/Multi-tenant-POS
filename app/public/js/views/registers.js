// US-904: register status. Which tills are online, which have gone quiet with
// a shift open, and how many offline sales each is holding.
import { api } from '../api.js';
import { can } from '../state.js';
import { esc, toast, errorToast, statusBadge, fmtDateTime } from '../ui.js';

let timer = null;
export function destroy() {
  clearInterval(timer);
  timer = null;
}

const STATUS = {
  online: ['Online', 'ok'], quiet: ['Quiet', 'warn'], silent: ['Not reporting', 'danger'], off: ['Off (no shift)', ''], never: ['Never connected', ''],
};
const since = (s) => (s == null ? '' : s < 90 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`);

export async function render(root) {
  destroy();
  root.innerHTML = `
    <div class="row between"><h1>Registers</h1><span class="muted small">Refreshes every 30 seconds</span></div>
    <div data-body><div class="empty">Loading…</div></div>`;
  const draw = async () => {
    const d = await api('/registers/status');
    const silent = d.registers.filter((r) => r.status === 'silent');
    const queued = d.registers.reduce((s, r) => s + r.queued_sales, 0);
    root.querySelector('[data-body]').innerHTML = `
      ${silent.length ? `<div class="banner warn" style="margin-bottom:1rem;border-radius:var(--radius)">
        <b>${silent.map((r) => esc(r.name)).join(', ')}</b> ${silent.length === 1 ? 'has' : 'have'} an open shift but ${silent.length === 1 ? 'has' : 'have'} not
        reported in for over ${d.silence_minutes} minutes. Managers have been emailed.</div>` : ''}
      <div class="kpis">
        <div class="kpi"><div class="label">Online</div><div class="value">${d.registers.filter((r) => r.status === 'online').length} / ${d.registers.length}</div></div>
        <div class="kpi"><div class="label">Not reporting with a shift open</div><div class="value ${silent.length ? 'text-danger' : ''}">${silent.length}</div></div>
        <div class="kpi"><div class="label">Offline sales waiting on devices</div><div class="value ${queued ? 'text-warn' : ''}">${queued}</div></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Register</th><th>Store</th><th>Status</th><th>Last report</th><th>Shift</th><th>Hardware</th><th class="num">Offline sales waiting</th></tr></thead>
        <tbody>${d.registers.map((r) => `<tr>
          <td><b>${esc(r.name)}</b></td><td>${esc(r.store_name)}</td>
          <td>${statusBadge(STATUS[r.status][0], STATUS[r.status][1])}${r.device_id ? `<div class="small muted">Device ${esc(r.device_id.slice(0, 8))}</div>` : ''}${r.clock_drift ? `<div class="small"><span class="badge warn">Clock ${clockDrift(r.clock_offset_ms)}</span></div>` : ''}</td>
          <td>${r.last_seen_at ? `${since(r.silent_seconds)}<div class="muted small">${esc(r.last_seen_by_name || '')}</div>` : '<span class="muted">—</span>'}</td>
          <td>${r.shift_id ? `Open since ${esc(fmtDateTime(r.shift_opened_at))}<div class="muted small">${esc(r.shift_opened_by || '')}</div>` : '<span class="muted">Closed</span>'}</td>
          <td class="small">${r.hardware ? (r.hardware.devices.length ? r.hardware.devices.map((d) => `${esc(d.kind)}: ${esc(d.model || d.name)}${d.supported ? '' : ' <span class="badge warn">unlisted</span>'}`).join('<br>')
            : '<span class="muted">Helper running, no devices</span>') : '<span class="muted">No helper</span>'}</td>
          <td class="num">${r.queued_sales || ''}${r.queued_sales && r.queued_since ? `<div class="small ${r.queue_stuck ? 'text-danger' : 'muted'}">since ${esc(fmtDateTime(r.queued_since))}${r.queue_stuck ? ': not syncing' : ''}</div>` : ''}</td></tr>`).join('')}</tbody></table></div>
      ${can('settings.manage') ? `<form class="row card" data-silence style="margin-top:1rem;align-items:flex-end">
        <label class="field"><span>Alert when a register with an open shift is silent for (minutes)</span>
          <input type="number" name="minutes" min="5" max="1440" value="${d.silence_minutes}" style="max-width:8rem"></label>
        <button class="btn">Save</button></form>` : ''}`;
    root.querySelector('[data-silence]')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/registers/silence', { method: 'PUT', body: { minutes: Number(e.target.minutes.value) } });
        toast('Saved', 'ok');
        draw().catch(errorToast);
      } catch (err) { errorToast(err); }
    });
  };
  await draw();
  timer = setInterval(() => draw().catch(() => {}), 30_000);
}

// F11: how far a till's clock is out, e.g. "6 min slow". Offline sale times come from it.
function clockDrift(offsetMs) {
  const min = Math.round(Math.abs(offsetMs) / 60_000);
  const amount = min >= 120 ? `${Math.round(min / 60)} h` : `${min} min`;
  return `${amount} ${offsetMs > 0 ? 'slow' : 'fast'}`;
}
