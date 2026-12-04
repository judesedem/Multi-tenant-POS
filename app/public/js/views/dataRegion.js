// US-1404: Settings → Data region. Where the business's data is kept (fixed
// at creation) and its backups, all stored in that region.
import { api } from '../api.js';
import { esc, toast, errorToast, fmtDateTime, fmtDate } from '../ui.js';

const size = (b) => (b > 1_048_576 ? `${(b / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

export async function dataRegionTab(el) {
  const d = await api('/data-region');
  const r = d.region;
  el.innerHTML = `
    <section class="card stack" style="max-width:820px">
      <h2>Data region</h2>
      <p>Your business's data is kept in <strong>${esc(r.name)}</strong> (${esc(r.location)}). The region was chosen when the business was created and cannot be changed.</p>
      <p class="muted small">Backups are written only to storage in the same region: <code>${esc(r.backup_location)}</code>. They are taken daily, kept for 30 days and encrypted (AES-256) before they leave TillCloud, with keys held in a separate key vault.</p>
      <div class="row"><button class="btn" data-run>Back up now</button></div>
    </section>
    <section class="card stack" style="max-width:820px;margin-top:1rem">
      <h3>Backups</h3>
      ${d.backups.length ? `<div class="table-wrap"><table><thead><tr><th>Taken</th><th>Status</th><th>Region</th><th class="num">Size</th><th class="num">Records</th><th>Encryption</th><th>Kept until</th></tr></thead><tbody>
        ${d.backups.map((b) => `<tr><td>${fmtDateTime(b.created_at)}</td>
          <td>${b.status === 'completed' ? '<span class="badge ok">Completed</span>' : b.status === 'expired' ? '<span class="badge">Expired</span>'
            : `<span class="badge danger">Failed</span> <span class="small text-danger">${esc(b.error)}</span>`}</td>
          <td>${esc(b.region_code)}</td><td class="num">${b.size_bytes ? size(b.size_bytes) : '—'}</td><td class="num">${b.row_count || '—'}</td><td class="small">${b.encryption ? `${esc(b.encryption.toUpperCase())} · key ${esc(b.key_id.slice(0, 8))}` : '—'}</td>
          <td>${b.status === 'completed' ? fmtDate(b.expires_at) : '—'}</td></tr>`).join('')}</tbody></table></div>`
        : '<div class="empty">The first backup is taken within the hour.</div>'}
    </section>`;
  el.querySelector('[data-run]').addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      await api('/data-region/backup', { method: 'POST' });
      toast('Backup completed', 'ok');
      dataRegionTab(el);
    } catch (err) {
      errorToast(err);
      e.target.disabled = false;
    }
  });
}
